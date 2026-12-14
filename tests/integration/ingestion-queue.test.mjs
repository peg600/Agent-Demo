import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openQueue } from '../../apps/ingestion/dist/queue-store.js';
import { drain, processItem, segmentationHash } from '../../apps/ingestion/dist/queue-worker.js';
import {
  inventory,
  readSnapshot,
  segment,
  digest,
} from '../../apps/ingestion/dist/queue-snapshot.js';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';

const requireApi = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { drizzle } = requireApi('drizzle-orm/node-postgres');
const { migrate } = requireApi('drizzle-orm/node-postgres/migrator');
const { Pool } = requireApi('pg');
const url = isolatedDatabase(process.env.GARD_E2E_DATABASE_URL);
const sql = new Pool({ connectionString: url, max: 2 });
const left = openQueue(url);
const right = openQueue(url);
before(async () => {
  assert.equal(
    (await sql.query("SELECT to_regnamespace('app') IS NULL AS empty")).rows[0].empty,
    true,
    'requires a fresh isolated database',
  );
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL('../../apps/api/drizzle/', import.meta.url)),
  });
  assert.deepEqual(await left.health(), { ready: true });
});
after(async () => {
  await Promise.all([left.close(), right.close(), sql.end()]);
});

function fixture(chunks = ['演示原文第一句。第二句。', '演示原文第二项。']) {
  return inventory({
    checkedOn: '2026-12-06',
    timezone: 'Asia/Shanghai',
    documents: chunks.map((text, i) => ({
      title: '演示' + i,
      url: 'https://example.org/guide',
      kind: 'guide',
      chunks: [text],
    })),
  });
}
async function expire(c) {
  const result = await sql.query(
    "UPDATE app.ingestion_items SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND lease_token=$2",
    [c.itemId, c.token],
  );
  assert.equal(result.rowCount, 1);
}

test('competing submitters and workers stage each document exactly once without publishing it', async () => {
  const snapshot = await readSnapshot();
  const [a, b] = await Promise.all([left.enqueue(snapshot), right.enqueue(snapshot)]);
  assert.equal(a, b);
  await assert.rejects(left.enqueue(fixture(), snapshot.inputHash), /conflict/);
  const counts = await Promise.all([drain(left, snapshot, a), drain(right, snapshot, b)]);
  assert.equal(counts[0].claimed + counts[1].claimed, 21);
  const status = await left.status(a);
  assert.equal(status.staged + status.needsReview, 21);
  assert.equal(status.failed, 0);
  const steps = await sql.query('SELECT stage,status,output FROM app.ingestion_steps');
  assert.equal(steps.rowCount, 42);
  assert.ok(steps.rows.every((s) => s.status === 'completed'));
  assert.ok(!JSON.stringify(steps.rows).includes(snapshot.documents[0].chunks[0]));
  assert.equal((await sql.query('SELECT * FROM app.knowledge_versions')).rowCount, 0);
  assert.equal(await left.cancel(a), false);
});

test('a stale owner cannot renew, write or fail after takeover; the worker resumes the verified segment step', async () => {
  const s = fixture(['一。二。']);
  const id = await left.enqueue(s);
  const c = await left.claim(id);
  assert.equal(await left.renew(c), true);
  assert.equal(await right.claim(id), null);
  const hash = segmentationHash(c);
  const output = segment(s.documents[0].chunks);
  assert.equal(await left.reserve(c, 'segment', hash), true);
  assert.equal(await left.reserve(c, 'segment', hash), false);
  assert.equal(await left.finish(c, 'segment', output), true);
  assert.equal(await left.reserve(c, 'quality', digest(output)), true);
  await expire(c);
  assert.equal(await left.renew(c), false);
  const next = await right.claim(id);
  assert.equal(next.itemId, c.itemId);
  assert.notEqual(next.token, c.token);
  assert.equal(await left.finish(c, 'quality', { clauses: 2, issues: [] }), false);
  assert.equal(await left.fail(c, 'PROCESSING_FAILED'), false);
  await processItem(right, next, s);
  assert.equal((await right.status(id)).state, 'staged');
  const steps = await sql.query(
    'SELECT stage,status,attempt FROM app.ingestion_steps WHERE item_id=$1 ORDER BY attempt,stage DESC',
    [next.itemId],
  );
  assert.deepEqual(steps.rows, [
    { stage: 'segment', status: 'completed', attempt: 1 },
    { stage: 'quality', status: 'interrupted', attempt: 1 },
    { stage: 'quality', status: 'completed', attempt: 2 },
  ]);
});

test('retry targets a changed item only, keeps review issues and never reruns staged siblings', async () => {
  const s = fixture(['第一条。', '无效�文字。', '第三条。']);
  const id = await left.enqueue(s);
  const first = await left.claim(id);
  await processItem(left, first, fixture(['已被替换。']));
  await drain(left, s, id);
  assert.deepEqual(await right.status(id), {
    jobId: id,
    state: 'partial',
    queued: 0,
    processing: 0,
    total: 3,
    failed: 1,
    staged: 1,
    needsReview: 1,
    cancelled: 0,
  });
  const problems = await right.issues(id);
  assert.equal(problems[0].errorCode, 'SOURCE_CHANGED');
  assert.equal(problems[1].issues[0].code, 'damaged');
  assert.doesNotMatch(JSON.stringify(problems), /已被替换|无效/);
  assert.equal(await right.retry(id, problems[1].itemId), false);
  assert.equal(await right.retry(randomUUID(), first.itemId), false);
  assert.equal(await right.retry(id, first.itemId), true);
  assert.equal(await right.retry(id, first.itemId), false);
  const last = await drain(right, s, id);
  assert.equal(last.claimed, 1);
  assert.equal(last.state, 'needs_review');
  assert.equal(last.staged, 2);
  const attempts = await sql.query(
    'SELECT attempts FROM app.ingestion_items WHERE job_id=$1 ORDER BY document_index',
    [id],
  );
  assert.deepEqual(
    attempts.rows.map((r) => r.attempts),
    [2, 1, 1],
  );
});

test('cancellation rejects late work and lease recovery is bounded', async () => {
  const s = fixture();
  const id = await left.enqueue(s);
  for (let i = 0; i < 3; i++) await expire(await left.claim(id));
  const c = await right.claim(id);
  assert.equal(c.documentIndex, 1);
  const failed = (await right.issues(id))[0];
  assert.equal(failed.errorCode, 'LEASE_EXHAUSTED');
  assert.equal(await right.reserve(c, 'segment', segmentationHash(c)), true);
  assert.equal(await left.cancel(id), true);
  assert.equal(await right.retry(id, failed.itemId), false);
  assert.equal(await right.renew(c), false);
  assert.equal(await right.finish(c, 'segment', segment(s.documents[1].chunks)), false);
  assert.equal(await right.claim(id), null);
  assert.equal((await left.status(id)).state, 'cancelled');
  assert.equal(
    (await sql.query('SELECT status FROM app.ingestion_steps WHERE item_id=$1', [c.itemId])).rows[0]
      .status,
    'cancelled',
  );
});

test('file daemon releases no paused work, restarts after process loss and reclaims an expired file lease', async () => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { daemonState } = await import('../../apps/ingestion/dist/daemon.js');
  const { actionJournal } = await import('../../apps/ingestion/dist/action-journal.js');
  const { withHeartbeat } = await import('../../apps/ingestion/dist/queue-worker.js');
  const state = daemonState(url);
  const queue = openQueue(url, 6, { allowLocal: false });
  const child = () =>
    spawn(process.execPath, ['apps/ingestion/dist/release.js', 'serve'], {
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        GARD_E2E_DATABASE_URL: url,
        INGESTION_POLL_MS: '300',
      },
      stdio: 'ignore',
      windowsHide: true,
    });
  const ready = async (p) => {
    for (let i = 0; i < 100; i++) {
      assert.equal(p.exitCode, null);
      if ((await state.health().catch(() => null))?.pid === p.pid) return;
      await delay(150);
    }
    throw Error('daemon not ready');
  };
  const terminate = async (p) => {
    if (p && p.exitCode === null && p.signalCode === null) {
      const closed = once(p, 'exit');
      p.kill('SIGKILL');
      await closed;
    }
  };
  let current;
  try {
    await state.setPause(true);
    const i = { sourceKey: 'file:private', documentIndex: 0, contentHash: digest('placeholder') };
    const job = await queue.enqueue({ items: [i], inputHash: i.contentHash }, randomUUID(), [{}]);
    current = child();
    await ready(current);
    assert.equal((await state.health()).paused, true);
    assert.equal((await queue.status(job)).queued, 1);
    await terminate(current);
    await assert.rejects(state.health());
    const c = await queue.claim(job);
    current = child();
    await ready(current);
    await withHeartbeat(queue, c, async (signal) => {
      const result = await actionJournal(queue, c, signal).perform(
        'tool',
        'parse_document',
        { probe: true },
        requireApi('zod').z.literal(true),
        async () => {
          await delay(15500, undefined, { signal });
          return true;
        },
      );
      assert.equal(result, true);
    });
    assert.equal((await queue.actions(job))[0].result, 'ok');
    assert.equal((await queue.status(job)).processing, 1);
    await expire(c);
    await state.setPause(false);
    for (let n = 0; n < 50 && !(await queue.status(job)).failed; n++) await delay(150);
    // The deliberately invalid manifest must be quarantined, without a model or external write.
    assert.equal((await queue.status(job)).failed, 1);
    assert.equal((await queue.issues(job))[0].attempts, 2);
    assert.equal(await queue.renew(c), false);
  } finally {
    await terminate(current);
    await queue.close();
  }
});

test('legacy Docling work blocks the new migration before changing the schema', async () => {
  const { readFile } = await import('node:fs/promises');
  const sqlGuard = (
    await readFile(
      new URL('../../apps/api/drizzle/0014_ingestion_feedback.sql', import.meta.url),
      'utf8',
    )
  ).split('--> statement-breakpoint')[0];
  const job = randomUUID(),
    item = randomUUID();
  await sql.query(
    "INSERT INTO app.ingestion_jobs (id,request_key,input_hash,strategy) VALUES ($1,$2,'old','docling-text-2.158.0+parse-7.29.1-v1')",
    [job, randomUUID()],
  );
  await sql.query(
    "INSERT INTO app.ingestion_items (id,job_id,source_key,document_index,content_hash) VALUES ($1,$2,'file:old',0,'old')",
    [item, job],
  );
  await assert.rejects(sql.query(sqlGuard), /Drain or resolve legacy/);
  await sql.query("UPDATE app.ingestion_items SET status='staged' WHERE id=$1", [item]);
  await sql.query(sqlGuard);
});
