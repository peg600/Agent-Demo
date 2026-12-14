import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';
import { openReleases, stageDocument } from '../../apps/ingestion/dist/releases.js';
import { openQueue } from '../../apps/ingestion/dist/queue-store.js';
import { drainFiles, enqueueFiles } from '../../apps/ingestion/dist/file-worker.js';
import {
  bootstrapKnowledge,
  disposeDataset,
  recoverDataset,
  disposeDocument,
  verifyCandidate,
} from '../../apps/ingestion/dist/document-index.js';
import {
  checkDelivery,
  publishedDocuments,
} from '../../apps/api/dist/adapters/knowledge-releases.js';
import { createKnowledgeRetriever } from '../../apps/api/dist/adapters/ragflow.js';
const api = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Client } = api('pg');
const { drizzle } = api('drizzle-orm/node-postgres');
const { migrate } = api('drizzle-orm/node-postgres/migrator');

async function isolated(operation) {
  const url = URL.parse(process.env.DATABASE_URL);
  assert.ok(
    url &&
      ['postgres:', 'postgresql:'].includes(url.protocol) &&
      url.hostname === '127.0.0.1' &&
      url.port === '5433' &&
      !url.hash &&
      !url.search,
  );
  url.pathname = '/postgres';
  const admin = new Client({ connectionString: url.href });
  const name = 'gard_e2e_release_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const connectionString = isolatedDatabase(url.href);
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + name);
    try {
      const db = new Client({ connectionString });
      await db.connect();
      const releases = openReleases(connectionString);
      const queue = openQueue(connectionString, 30, { allowLocal: false });
      const env = {
        ...process.env,
        DATABASE_URL: connectionString,
        KNOWLEDGE_RELEASES: 'database',
      };
      try {
        await migrate(drizzle(db), { migrationsFolder: 'apps/api/drizzle' });
        await operation({ db, releases, queue, env });
      } finally {
        await Promise.all([db.end(), queue.close(), releases.close()]);
      }
    } finally {
      await admin.query('DROP DATABASE ' + name);
    }
  } finally {
    await admin.end();
  }
}

const fixture = `
from docx import Document
from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
import json, base64
from pathlib import Path
pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))
for name,content in [('doc.pdf','测试专场竞买保证金为人民币12345元。'),('blank.pdf','')]:
    pdf=Canvas(name)
    pdf.setFont('STSong-Light',14)
    pdf.drawString(25,750,content)
    pdf.showPage()
    if content:
        pdf.setFont('STSong-Light',14)
        pdf.drawString(25,750,'本专场须于拍卖前办理竞买登记。')
        pdf.showPage()
    pdf.save()
word=Document()
word.add_heading('测试规则',1)
word.add_paragraph('测试专场竞买保证金为人民币67890元。')
word.save('doc.docx')
print(json.dumps([base64.b64encode(Path(n).read_bytes()).decode() for n in ('doc.pdf','doc.docx','blank.pdf')]))
`;

async function withInbox(run) {
  const context = execFileSync(
    'docker',
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
  assert.ok(!process.env.DOCKER_HOST && /^(npipe|unix):\/\//.test(context));
  const files = ['doc.pdf', 'doc.docx', 'blank.pdf'];
  const bytes = JSON.parse(
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--tmpfs',
        '/tmp:size=64m',
        '--memory=1g',
        '--cpus=2',
        '-i',
        'gard-docling:031',
        'python',
        '-',
      ],
      { encoding: 'utf8', input: fixture, windowsHide: true, timeout: 60000 },
    ),
  );
  const dir = await mkdtemp(join(tmpdir(), 'gard-release-'));
  const created = [];
  try {
    for (const [i, name] of files.entries()) {
      await writeFile(join(dir, name), Buffer.from(bytes[i], 'base64'));
      created.push(name);
    }
    const rows = files.map((file, i) => ({
      file,
      key: 'rules-' + i,
      template: 'rules',
      title: '测例' + i,
      url: null,
      effectiveAt: '2020-01-01T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
      scope: {
        kind: 'session',
        eventId: 'gd-2026-cn006',
        sessionId: 'gd-2026-cn006-008-0' + (31 - i),
      },
    }));
    await writeFile(join(dir, 'batch.json'), JSON.stringify(rows));
    created.push('batch.json');
    await run(dir, rows);
  } finally {
    for (const name of created) await unlink(join(dir, name));
    await rmdir(dir);
  }
}
const skip = process.env.GARD_LIVE_RELEASES !== '1';
test('real local release queue, source migration and Docling retrieval', { skip }, async (t) =>
  isolated(async ({ db, queue, releases, env }) => {
    const signal = AbortSignal.timeout(180000);
    const imported = await bootstrapKnowledge(releases, env);
    assert.equal(imported.inserted, 21);
    assert.equal((await bootstrapKnowledge(releases, env)).inserted, 0);
    assert.equal((await publishedDocuments(env, signal)).sources.length, imported.legacyEligible);
    const documents = await releases.listDocuments();
    assert.equal(documents.length, 21);
    assert.equal(documents.filter((d) => d.active).length, imported.legacyEligible);
    const retriever = createKnowledgeRetriever(env);
    const original = await retriever.retrieve('委托他人代领拍品需要准备什么材料？', signal);
    assert.ok(original.some((c) => c.text.includes('提货授权书')));
    t.diagnostic(
      'Imported ' +
        imported.inserted +
        ' verified originals, ' +
        imported.legacyEligible +
        ' effective. Existing retrieval OK.',
    );
    await withInbox(async (dir, rows) => {
      const cancelled = await enqueueFiles(queue, 'batch.json', randomUUID(), dir);
      const claim = await queue.claim(cancelled);
      assert.ok(await queue.cancel(cancelled));
      assert.equal(await queue.remember(claim, 'late-dataset'), false);
      assert.equal(await queue.remember(claim, 'foreign-dataset'), false);
      const disposed = [];
      assert.equal(
        await queue.disposeCancelled(async (itemId, datasetId) => {
          disposed.push([itemId, datasetId]);
        }),
        1,
      );
      assert.deepEqual(disposed, [[claim.itemId, 'late-dataset']]);
      assert.equal((await queue.status(cancelled)).state, 'cancelled');
      const job = await enqueueFiles(queue, 'batch.json', undefined, dir);
      try {
        assert.equal(await enqueueFiles(queue, 'batch.json', undefined, dir), job);
        const result = await drainFiles(queue, job, dir);
        assert.equal(result.failed, 0, JSON.stringify(result.files));
        assert.equal(result.needsReview, 1);
        assert.equal(result.staged, 2);
        assert.equal(
          (await db.query('SELECT 1 FROM app.ingestion_actions WHERE artifact IS NOT NULL'))
            .rowCount,
          0,
        );
        const revision = [{ ...rows[2], file: 'doc.pdf' }];
        await writeFile(join(dir, 'batch.json'), JSON.stringify(revision));
        const normal = await enqueueFiles(queue, 'batch.json', undefined, dir);
        await assert.rejects(
          enqueueFiles(queue, 'batch.json', undefined, dir, randomUUID()),
          /Revision/,
        );
        const revised = await enqueueFiles(
          queue,
          'batch.json',
          undefined,
          dir,
          result.files[2].itemId,
        );
        assert.notEqual(normal, revised);
        assert.equal(
          await enqueueFiles(queue, 'batch.json', undefined, dir, result.files[2].itemId),
          revised,
        );
        assert.equal(
          (
            await db.query(
              'SELECT supersedes FROM app.ingestion_files f JOIN app.ingestion_items i ON i.id=f.item_id WHERE i.job_id=$1',
              [revised],
            )
          ).rows[0].supersedes,
          result.files[2].itemId,
        );
        try {
          const fixed = await drainFiles(queue, revised, dir);
          assert.equal(fixed.staged, 1);
          assert.equal(fixed.files[0].releaseStatus, 'verified');
          assert.equal(fixed.files[0].supersedes, result.files[2].itemId);
          assert.equal((await queue.files(job))[2].status, 'needs_review');
          await assert.rejects(
            releases.publish(fixed.files[0].releaseId, async () => {}),
            /Approval/,
          );
        } finally {
          const staged = await db.query(
            'SELECT f.item_id,f.dataset_id FROM app.ingestion_files f JOIN app.ingestion_items i ON i.id=f.item_id WHERE i.job_id=$1 AND f.dataset_id IS NOT NULL',
            [revised],
          );
          for (const item of staged.rows) await disposeDataset(item.item_id, item.dataset_id, env);
        }
        let lost;
        const disconnect = {
          ...queue,
          async remember(c, id) {
            lost = { item: c.itemId, id };
            await queue.cancel(normal);
            throw new Error('Lost dataset receipt');
          },
        };
        try {
          await drainFiles(disconnect, normal, dir);
          assert.ok(lost);
          assert.equal(await recoverDataset(lost.item, env), lost.id);
          assert.equal(
            await queue.disposeCancelled(
              (item, id) => disposeDataset(item, id, env),
              (i) => recoverDataset(i, env),
            ),
            1,
          );
          assert.equal(await recoverDataset(lost.item, env), null);
        } finally {
          if (lost) await disposeDataset(lost.item, lost.id, env);
        }
        assert.equal((await drainFiles(queue, job, dir)).claimed, 0);
        for (const [i, file] of result.files.slice(0, 2).entries()) {
          const { releaseId: id } = file;
          const scope = rows[i].scope;
          const query = () => retriever.retrieve('测试专场竞买保证金是多少？', signal, scope);
          assert.deepEqual(await query(), []);
          await assert.rejects(
            releases.publish(id, async () => {}),
            /Approval/,
          );
          await releases.approve(id);
          await releases.publish(id, (r) => verifyCandidate(r, signal, env));
          const chunks = await query();
          assert.ok(chunks.some((c) => c.text.includes(i ? '67890' : '12345')));
          if (!i) {
            const anchor = chunks.find((c) => c.text.includes('12345'));
            const nearby = await retriever.context(anchor, signal, scope);
            assert.equal(nearby.length, 1);
            assert.ok(nearby[0].text.includes('竞买登记'));
            assert.deepEqual(
              await retriever.context({ ...anchor, text: '篡改' }, signal, scope),
              [],
            );
          }
          assert.ok(await checkDelivery(db, chunks));
          assert.ok(await releases.withdraw(id));
          assert.equal(await checkDelivery(db, chunks), false);
          assert.deepEqual(await query(), []);
        }
        assert.equal(await releases.cleanup('document', (row) => disposeDocument(row, env)), 2);
        assert.equal(await releases.cleanup('document', (row) => disposeDocument(row, env)), 0);
        t.diagnostic(
          'Isolated PDF and DOCX candidates staged, verified, published, withdrawn, cleaned. Blank PDF required review.',
        );
      } finally {
        const created = await db.query(
          'SELECT f.item_id,f.dataset_id FROM app.ingestion_files f INNER JOIN app.ingestion_items i ON i.id=f.item_id WHERE i.job_id=$1 AND f.dataset_id IS NOT NULL',
          [job],
        );
        for (const item of created.rows) await disposeDataset(item.item_id, item.dataset_id, env);
      }
    });
  }),
);

test(
  'approval binds the role, channel, lot and expiry, including delayed publication',
  { skip },
  async () =>
    isolated(async ({ db, releases }) => {
      const scope = {
        kind: 'session',
        eventId: 'gd-2026-cn006',
        sessionId: 'gd-2026-cn006-008-031',
        role: 'buyer',
        channel: 'phone',
        lotId: '1126060272',
      };
      const source = {
        title: '范围测试',
        url: null,
        datasetId: 'isolated',
        documentId: 'rules',
        version: 'v1',
        approved: true,
        scope,
        effectiveAt: '2020-01-01T00:00:00Z',
        expiresAt: '2099-01-01T00:00:00Z',
      };
      const stage = async (change) => {
        await db.query('BEGIN');
        try {
          const v = await stageDocument(
            db,
            'file:bound',
            { ...source, ...change },
            { strategy: 'test' },
          );
          await db.query('COMMIT');
          return v;
        } catch (e) {
          await db.query('ROLLBACK');
          throw e;
        }
      };
      const current = await stage({});
      await releases.approve(current.id);
      const changed = [];
      for (const dimension of [
        { role: 'seller' },
        { channel: 'online' },
        { lotId: '1126060273' },
        { sessionId: 'gd-2026-cn006-008-030' },
      ]) {
        const item = await stage({ scope: { ...scope, ...dimension } });
        assert.notEqual(current.id, item.id);
        await assert.rejects(
          releases.publish(item.id, async () => {}),
          /Approval/,
        );
        changed.push(item);
      }
      const expiry = await stage({ expiresAt: new Date(Date.now() + 1100).toISOString() });
      await releases.approve(expiry.id);
      await assert.rejects(
        releases.publish(expiry.id, async () => {
          await new Promise((r) => setTimeout(r, 1250));
        }),
        /window/,
      );
      await releases.approve(changed[0].id);
      await assert.rejects(
        releases.publish(changed[0].id, async () => {
          await releases.publish(current.id, async () => {});
        }),
        /Stale/,
      );
      assert.equal((await releases.get(current.id)).status, 'published');
      await db.query(
        "UPDATE app.release_versions SET ref=jsonb_set(ref,'{scope,channel}','\"online\"') WHERE id=$1",
        [current.id],
      );
      await assert.rejects(releases.get(current.id), /digest/);
    }),
);

test('release fencing, idempotence, retry, time windows and reconciliation', { skip }, async () =>
  isolated(async ({ db, releases: r }) => {
    const ref = (char, lotId = '123') => ({ lotId, recordVersion: char.repeat(64) });
    const catalogue = { sessionId: 'test', itemCode: 2608 };
    const stage = (x) => r.stageLot(x, undefined, undefined, catalogue);
    const v1 = await stage(ref('1'));
    const verify = async () => {};
    await r.approve(v1.id);
    await r.publish(v1.id, verify);
    assert.equal((await stage(ref('1'))).id, v1.id);
    const v2 = await stage(ref('2'));
    const v3 = await stage(ref('3'));
    await r.approve(v2.id);
    await r.approve(v3.id);
    await assert.rejects(
      r.publish(v2.id, async () => {
        throw Error('probe failed');
      }),
      /probe failed/,
    );
    assert.ok(await checkDelivery(db, [], [ref('1')]));
    await assert.rejects(
      r.publish(v2.id, async () => {
        await r.publish(v3.id, verify);
      }),
      /Stale/,
    );
    assert.ok(await checkDelivery(db, [], [ref('3')]));
    assert.equal(await checkDelivery(db, [], [ref('1')]), false);
    const duplicate = await stage(ref('4', '456'));
    await r.approve(duplicate.id);
    await assert.rejects(r.publish(duplicate.id, verify), /release_active_lot/);
    assert.equal(await r.withdraw(v1.id), false);
    assert.equal(await r.withdraw(v3.id), true);
    assert.equal(await checkDelivery(db, [], [ref('3')]), false);
    await assert.rejects(r.publish(v3.id, verify));
    await assert.rejects(
      r.cleanup('lot', async () => {
        throw Error('offline');
      }),
      /offline/,
    );
    const reusing = await stage(ref('3'));
    assert.notEqual(reusing.id, v3.id);
    const cleaned = [];
    assert.equal(
      await r.cleanup('lot', async (row) => {
        cleaned.push(row.id);
      }),
      3,
    );
    assert.deepEqual(cleaned, [v1.id, v2.id]);
    const future = await r.stageLot(ref('5'), '2099-01-01T00:00:00Z');
    const expired = await r.stageLot(ref('6'), undefined, '2000-01-01T00:00:00Z');
    for (const { id } of [future, expired]) {
      await r.approve(id);
      await assert.rejects(r.publish(id, verify), /window/);
      assert.equal((await r.get(id)).status, 'approved');
    }
    await db.query('UPDATE app.release_versions SET metadata=\'{"changed":true}\' WHERE id=$1', [
      future.id,
    ]);
    await assert.rejects(r.get(future.id), /digest/);
  }),
);

const liveAgent = process.env.GARD_LIVE_INGESTION_AGENT === '1';
test(
  'ingestion graph chooses by content, verifies a candidate and never grants model publication',
  { skip: !liveAgent },
  async (t) =>
    isolated(async ({ db, queue, env }) =>
      withInbox(async (dir, rows) => {
        const source = {
          ...rows[0],
          template: 'auto',
          gold: [
            {
              kind: 'paraphrase',
              query: '本场何时办理竞买登记？',
              answer: '拍卖前',
              evidence: ['本专场须于拍卖前办理竞买登记。'],
            },
          ],
        };
        await writeFile(join(dir, 'batch.json'), JSON.stringify([source]));
        const job = await enqueueFiles(queue, 'batch.json', undefined, dir);
        try {
          const result = await drainFiles(queue, job, dir);
          const { fileReport } = await import('../../apps/ingestion/dist/file-report.js');
          const { actions, issues, metrics } = await fileReport(queue, job);
          assert.equal(metrics.processed, 1);
          assert.ok(metrics.total.inputTokens > 0);
          t.diagnostic(JSON.stringify(metrics));
          t.diagnostic(
            JSON.stringify({
              calls: actions.map((a) => [a.operation, a.result, a.inputTokens, a.outputTokens]),
              issues: issues.map((i) => i.issues?.map((x) => x.code)),
            }),
          );
          assert.ok(actions.some((a) => a.kind === 'model' && a.inputTokens > 0));
          assert.ok(actions.some((a) => a.operation === 'use_clauses' && a.result === 'ok'));
          assert.ok(!JSON.stringify(actions).includes('12345'));
          assert.equal(result.failed, 0);
          assert.ok(actions.some((a) => a.operation === 'offline_questions'));
          assert.equal(
            (
              await db.query(
                'SELECT count(*)::int AS n FROM app.release_heads WHERE current_id IS NOT NULL',
              )
            ).rows[0].n,
            0,
          );
          if (result.needsReview) {
            assert.ok(issues.length);
            assert.equal(result.staged, 0);
            assert.equal(result.files[0].releaseId, null);
          } else {
            assert.equal(result.files[0].releaseStatus, 'verified');
            const reports = (
              await db.query('SELECT metadata FROM app.release_versions WHERE id=$1', [
                result.files[0].releaseId,
              ])
            ).rows[0].metadata.reports;
            assert.ok(reports.length);
            assert.equal(reports.at(-1).human.passed, 1);
            assert.equal(reports.at(-1).generated.passed, reports.at(-1).generated.total);
            t.diagnostic(JSON.stringify(reports));
          }
        } finally {
          for (const f of (
            await db.query(
              'SELECT item_id,dataset_id FROM app.ingestion_files WHERE dataset_id IS NOT NULL',
            )
          ).rows)
            await disposeDataset(f.item_id, f.dataset_id, env);
        }
      }),
    ),
);

test(
  'OCR is local to anomalous pages, blank pages stay isolated and tool limits survive retry',
  { skip: process.env.GARD_LIVE_OCR !== '1' },
  async (t) =>
    isolated(async ({ queue, db, env }) => {
      const { parseFile, ocrPage } = await import('../../apps/ingestion/dist/file-worker.js');
      const { actionJournal } = await import('../../apps/ingestion/dist/action-journal.js');
      const { prepareDocument } = await import('../../apps/ingestion/dist/document-agent.js');
      const { digest } = await import('../../apps/ingestion/dist/queue-snapshot.js');
      const { daemonState } = await import('../../apps/ingestion/dist/daemon.js');
      const script = `
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.utils import ImageReader
from PIL import Image,ImageDraw,ImageFont
from io import BytesIO
import base64
dest=BytesIO()
doc=Canvas(dest)
for page in range(1,31):
    if page in (8,9,10,17):
        im=Image.new("RGB",(1100,220),"white")
        ImageDraw.Draw(im).text((40,60),"Auction registration page %d"%page,fill="black",font=ImageFont.load_default(size=55))
        doc.drawImage(ImageReader(im),35,400,width=520,height=104)
    else:
        doc.drawString(40,500,"Auction rule %d"%page)
    doc.showPage()
doc.save()
print(base64.b64encode(dest.getvalue()).decode())
`;
      assert.ok(
        !process.env.DOCKER_HOST &&
          /^(npipe|unix):\/\//.test(
            execFileSync(
              'docker',
              ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
              { encoding: 'utf8', windowsHide: true },
            ).trim(),
          ),
      );
      const bytes = Buffer.from(
        execFileSync(
          'docker',
          [
            'run',
            '--rm',
            '--pull=never',
            '--network=none',
            '--read-only',
            '--tmpfs',
            '/tmp:size=64m',
            '--memory=1g',
            '--cpus=2',
            '-i',
            'gard-docling:031',
            'python',
            '-',
          ],
          { input: script, windowsHide: true, encoding: 'utf8' },
        ).trim(),
        'base64',
      );
      const signal = AbortSignal.timeout(220000);
      const parsed = await parseFile(bytes, signal);
      assert.deepEqual(
        parsed.quality.issues.map((i) => i.chunk + 1),
        [8, 9, 10, 17],
      );
      const item = { sourceKey: 'file:scan', documentIndex: 0, contentHash: digest(parsed) };
      const job = await queue.enqueue({ items: [item], inputHash: item.contentHash }, undefined, [
        {},
      ]);
      const c = await queue.claim(job);
      const journal = actionJournal(queue, c, signal, env);
      const host = { claim: c, journal, signal, deadline: Date.now() + 210000 };
      const read = [];
      const timer = setInterval(() => void queue.renew(c), 4000);
      try {
        const result = await prepareDocument(
          host,
          parsed,
          async (page, layout, s) => {
            read.push(page);
            return ocrPage(bytes, page, layout, s);
          },
          { template: 'rules', scope: { kind: 'general' } },
        );
        t.diagnostic(
          JSON.stringify({
            read,
            actions: (await queue.actions(job)).map((a) => a.operation),
            problems: result.quality.issues.map((i) => i.code),
          }),
        );
        assert.deepEqual(read, [8, 9, 10, 17]);
        assert.deepEqual(result.quality.issues, []);
        for (const [i, b] of result.blocks.entries()) {
          if (read.includes(i + 1)) assert.match(b.text, /registration/i);
          else assert.equal(digest(b), digest(parsed.blocks[i]));
        }
        await queue.fail(c, 'PROCESSING_FAILED');
        assert.ok(await queue.retry(job, c.itemId));
        const again = await queue.claim(job);
        const recovered = actionJournal(queue, again, signal, {
          ...env,
          INGESTION_MODEL_LIMIT: '1',
        });
        const resumed = await prepareDocument(
          { ...host, journal: recovered, claim: again },
          parsed,
          async () => {
            throw Error('OCR unexpectedly repeated');
          },
          { template: 'rules', scope: { kind: 'general' } },
        );
        assert.deepEqual(resumed, result);
        await assert.rejects(
          recovered.perform('model', 'different', {}, api('zod').z.boolean(), async () => true),
          { code: 'BUDGET_EXHAUSTED' },
        );
        assert.ok(await queue.cancel(job));
        assert.equal(await queue.renew(again), false);
        const state = daemonState(env.DATABASE_URL);
        const abort = new AbortController();
        await state.setPause(true);
        const serving = state.serve(queue, abort.signal, async () => {});
        try {
          await new Promise((resolve) => setTimeout(resolve, 700));
          assert.equal((await state.health()).paused, true);
          await state.setPause(false);
          assert.equal(await state.paused(), false);
        } finally {
          abort.abort();
          await serving;
        }
        assert.equal(
          (await db.query('SELECT count(*)::int AS n FROM app.release_versions')).rows[0].n,
          0,
        );
      } finally {
        clearInterval(timer);
      }
    }),
);

test(
  'diagnose a missed exception with an immutable cohort and a real local index',
  { skip: !liveAgent },
  async (t) =>
    isolated(async ({ queue, env }) => {
      const { inspectDocling } = await import('../../apps/ingestion/dist/ragflow-stage.js');
      const { indexDocument, removeReplaced, lookup } =
        await import('../../apps/ingestion/dist/document-index.js');
      const { digest } = await import('../../apps/ingestion/dist/queue-snapshot.js');
      const { feedback } = await import('../../apps/ingestion/dist/feedback.js');
      const { actionJournal } = await import('../../apps/ingestion/dist/action-journal.js');
      const blocks = [
        '书画专场竞买人须提前缴纳保证金八千元。',
        '但受邀会员除外。',
        '前款豁免仅适用于本人，禁止转借证件。',
      ].map((text, i) => ({ location: 'page:' + (i + 1), text }));
      const doc = inspectDocling({ format: 'pdf', blocks, digest: digest(blocks) });
      const item = { sourceKey: 'file:probe', documentIndex: 0, contentHash: doc.digest };
      const job = await queue.enqueue({ items: [item], inputHash: doc.digest }, undefined, [{}]);
      const claim = await queue.claim(job);
      const signal = AbortSignal.timeout(120000);
      const journal = actionJournal(queue, claim, signal, env);
      const timer = setInterval(() => void queue.renew(claim), 5000);
      let active;
      const port = {
        index: async (current) =>
          (active = await indexDocument(
            current,
            claim.itemId,
            active?.datasetId ?? null,
            (id) => queue.remember(claim, id),
            signal,
            { confirmed: false, reserve: () => journal.note('create_empty_dataset', claim.itemId) },
            env,
          )),
        replace: async (target, removed) =>
          removeReplaced(claim.itemId, target, removed, signal, env),
        search: async (target, query) => lookup(target, query, signal, env),
      };
      try {
        const target = await port.index(doc);
        const gold = [
          {
            kind: 'exception',
            query: '想参加书画场，谁不必预缴八千元？',
            answer: '受邀会员',
            evidence: ['书画专场竞买人须提前缴纳保证金八千元。', '但受邀会员除外。'],
          },
        ];
        const out = await feedback(
          { claim, journal, signal, deadline: Date.now() + 110000 },
          doc,
          target,
          gold,
          port,
        );
        const actions = await queue.actions(job);
        t.diagnostic(
          JSON.stringify({
            review: out.review,
            actions: actions.map((a) => a.operation),
            reports: out.reports.map((r) => ({
              kinds: r.items.map((i) => i.kind),
              human: r.human,
              generated: r.generated,
              reasons: r.items.map((i) => i.reason),
            })),
          }),
        );
        assert.ok(actions.some((a) => a.operation === 'offline_questions' && a.inputTokens > 0));
        if (out.reports.length) {
          const first = out.reports[0];
          const kinds = first.items.filter((i) => i.origin === 'generated').map((i) => i.kind);
          for (const k of [
            'paraphrase',
            'negation',
            'cross_reference',
            'exception',
            'unanswerable',
          ])
            assert.ok(kinds.includes(k));
          for (const report of out.reports) assert.equal(report.setHash, first.setHash);
          if (out.reports.length === 2) assert.notEqual(first.target, out.reports[1].target);
        }
        if (!out.review) assert.ok(out.reports.at(-1).items.every((i) => i.passed));
        assert.equal((await queue.files(job))[0].releaseId, null);
      } finally {
        clearInterval(timer);
        await queue.cancel(job);
        if (active) await disposeDataset(claim.itemId, active.datasetId, env);
      }
    }),
);
