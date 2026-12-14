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
