import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';
import { openReleases } from '../../apps/ingestion/dist/releases.js';
import { openQueue } from '../../apps/ingestion/dist/queue-store.js';
import { drainFiles, enqueueFiles } from '../../apps/ingestion/dist/file-worker.js';
import {
  bootstrapKnowledge,
  disposeDataset,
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
