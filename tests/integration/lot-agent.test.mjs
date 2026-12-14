import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openReleases } from '../../apps/ingestion/dist/releases.js';
import { inventoryNames, localLotStore } from '../../apps/ingestion/dist/lot-local.js';
import { lotCommand } from '../../apps/ingestion/dist/lot-cli.js';
import { autumnSample } from '../../apps/ingestion/dist/lots-sample.js';
import { lotBatch, lotControl } from '../../apps/ingestion/dist/lot-queue.js';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';

const api = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Client } = api('pg');
const { drizzle } = api('drizzle-orm/node-postgres');
const { migrate } = api('drizzle-orm/node-postgres/migrator');

async function scratch(run) {
  const url = URL.parse(process.env.DATABASE_URL);
  assert.ok(url?.hostname === '127.0.0.1' && url.port === '5433' && !url.search && !url.hash);
  url.pathname = '/postgres';
  const admin = new Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  const name = 'gard_e2e_lotagent_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const connection = isolatedDatabase(url.href);
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + name);
    try {
      const db = new Client({ connectionString: connection });
      await db.connect();
      try {
        await migrate(drizzle(db), { migrationsFolder: 'apps/api/drizzle' });
        await run({ connection, local: false }, db);
      } finally {
        await db.end();
      }
    } finally {
      await admin.query('DROP DATABASE ' + name);
    }
  } finally {
    await admin.end();
  }
}

// A deliberately lost ES acknowledgement simulates one worker crashing after
// the external write. The real ES round-trip has a separate opt-in test.
function fixture() {
  const records = new Map();
  const counts = { embed: 0, put: 0 };
  let loseAck = true;
  const embedding = {
    model: 'fixture-v1',
    dimensions: 2,
    async embed() {
      counts.embed++;
      return [1, 0];
    },
  };
  const backend = {
    store: {
      async get(_target, id) {
        return records.get(id) ?? null;
      },
      async put(_target, id, doc) {
        counts.put++;
        records.set(id, doc);
        if (loseAck) {
          loseAck = false;
          throw Error('Lost external response');
        }
      },
    },
    async verify(ref) {
      return records.get(ref.lotId + '-' + ref.recordVersion);
    },
    async refresh() {},
  };
  return { backend, embedding, records, counts };
}

test(
  'global offline limits fence writes, exhausted evidence and unsafe tracing never stage',
  { skip: process.env.GARD_LIVE_LOT_QUEUE !== '1' },
  async () => {
    await scratch(async (scope) => {
      const { rows, parents } = await autumnSample();
      const { backend, embedding, counts } = fixture();
      const run = (i, env) => lotBatch(scope, [rows[i]], parents, backend, embedding, env, 'stage');
      const lookup = await run(0, { INGESTION_TOOL_LIMIT: '1' });
      assert.equal(lookup.results[0].reason, 'budget');
      assert.deepEqual(
        lookup.actions.map((a) => a.operation),
        ['embed_lot'],
      );
      const put = await run(1, { INGESTION_TOOL_LIMIT: '2' });
      assert.equal(put.results[0].reason, 'budget');
      assert.deepEqual(
        put.actions.map((a) => a.operation),
        ['embed_lot', 'read_lot_candidate'],
      );
      backend.store.cachedVector = async () => null;
      const cached = await run(2, { INGESTION_TOOL_LIMIT: '1' });
      assert.equal(cached.results[0].reason, 'budget');
      assert.deepEqual(
        cached.actions.map((a) => a.operation),
        ['cached_lot_vector'],
      );
      assert.equal((await run(3, { LANGCHAIN_DEBUG: 'true' })).counts.failed, 1);
      assert.equal((await run(4, { INGESTION_DEADLINE_MS: '-1' })).counts.failed, 1);
      assert.deepEqual(counts, { embed: 2, put: 0 });
    });
  },
);

test(
  'lost PUT acknowledgement is reconciled without deleting active, verified, published or shared versions',
  { skip: process.env.GARD_LIVE_LOT_QUEUE !== '1' },
  async () => {
    await scratch(async (scope) => {
      const { rows, parents } = await autumnSample();
      const { backend, embedding, records } = fixture();
      const release = openReleases(scope.connection);
      const remove = async (ref) => records.delete(ref.lotId + '-' + ref.recordVersion);
      const stale = () =>
        release.cleanup('lot', async (r) => {
          await remove(r.ref);
        });
      const reconcile = () => release.cleanupLotOrphans(remove);
      const run = (env) => lotBatch(scope, [rows[0]], parents, backend, embedding, env, 'stage');
      try {
        const orphan = await run({});
        assert.equal(orphan.counts.failed, 1);
        assert.equal(records.size, 1);
        const original = backend.verify;
        backend.verify = async (ref) => {
          assert.equal(await stale(), 0);
          assert.equal(await reconcile(), 0);
          assert.equal(records.size, 1);
          return original(ref);
        };
        const another = await run({ DEEPSEEK_CHAT_MODEL: 'same-known-template' });
        assert.equal(another.counts.staged, 1);
        const id = another.results[0].release.id;
        assert.equal(await reconcile(), 0);
        await release.approve(id);
        assert.equal(await reconcile(), 0);
        await release.publish(id, (r) => original(r.ref));
        assert.equal(await reconcile(), 0);
        await release.withdraw(id);
        await lotControl(scope, 'retry', orphan.jobId, orphan.results[0].itemId);
        const restaged = await run({});
        assert.equal(restaged.counts.staged, 1);
        assert.equal(await stale(), 1);
        assert.equal(await reconcile(), 0);
        assert.equal(records.size, 1);
        const failed = fixture();
        const lost = await lotBatch(
          scope,
          [rows[1]],
          parents,
          failed.backend,
          embedding,
          {},
          'stage',
        );
        assert.equal(lost.counts.failed, 1);
        await assert.rejects(
          release.cleanupLotOrphans(async () => {
            throw Error('external cleanup unavailable');
          }),
        );
        const retry = () =>
          release.cleanupLotOrphans(async (ref) =>
            failed.records.delete(ref.lotId + '-' + ref.recordVersion),
          );
        assert.equal(await retry(), 1);
        assert.equal(await retry(), 0);
        assert.equal(failed.records.size, 0);
        assert.equal(records.size, 1);
      } finally {
        await release.close();
      }
    });
  },
);

test(
  'cancel directly after real ES create, then reconcile the exact owned candidate through cleanup',
  { skip: process.env.GARD_LIVE_LOT_ORPHANS !== '1' },
  async () => {
    await scratch(async (scope, db) => {
      const { rows, parents } = await autumnSample();
      const { index } = inventoryNames(scope.connection);
      assert.match(index, /^gard_e2e_lotagent_[0-9a-f]{32}_lots$/);
      const backend = await localLotStore(scope.connection, false, true);
      try {
        const embedding = await backend.embedding();
        const run = (mode) => lotBatch(scope, [rows[0]], parents, backend, embedding, {}, mode);
        const { jobId } = await run('enqueue');
        const put = backend.store.put;
        let document;
        backend.store.put = async (...args) => {
          await put(...args);
          document = args[2];
          await lotControl(scope, 'cancel', jobId);
        };
        assert.equal((await run('stage')).counts.cancelled, 1);
        assert.ok(document);
        const ref = { lotId: document.lotId, recordVersion: document.recordVersion };
        const read = () =>
          backend.store.get(
            'auction_lots_stage_v1',
            ref.lotId + '-' + ref.recordVersion,
            new AbortController().signal,
          );
        assert.ok(await read());
        assert.equal((await db.query('SELECT id FROM app.release_versions')).rowCount, 0);
        const cleanup = () => lotCommand(['cleanup'], { GARD_E2E_DATABASE_URL: scope.connection });
        assert.equal((await cleanup()).orphansRemoved, 1);
        assert.equal(await read(), null);
        assert.equal((await cleanup()).orphansRemoved, 0);
      } finally {
        const response = await promisify(execFile)(
          'docker',
          [
            'compose',
            '-p',
            'gard-local',
            '-f',
            'compose.yaml',
            'exec',
            '-T',
            'es01',
            'sh',
            '-c',
            'exec curl -q -fsS --noproxy "*" -u "elastic:$ELASTIC_PASSWORD" -X DELETE "$1"',
            'curl',
            'http://127.0.0.1:9200/' + index,
          ],
          { timeout: 35000, windowsHide: true },
        );
        assert.equal(JSON.parse(response.stdout).acknowledged, true);
      }
    });
  },
);
test(
  'one failed lot resumes verified steps, corrections require fresh evidence, cancelled work stops',
  { skip: process.env.GARD_LIVE_LOT_QUEUE !== '1' },
  async (t) => {
    await scratch(async (scope, db) => {
      const { backend, embedding, counts } = fixture();
      const { rows, parents } = await autumnSample();
      const mixed = [
        rows[0],
        rows[1],
        { ...rows[2], passages: [{ kind: 'description', quote: '作者：李某。' }] },
      ];
      const run = (r = mixed, mode = 'stage', id) =>
        lotBatch(scope, r, parents, backend, embedding, {}, mode, id);
      const queued = await run(mixed, 'enqueue');
      assert.equal(queued.counts.queued, 3);
      await assert.rejects(run(rows, 'resume', queued.jobId));
      const first = await run();
      assert.equal(first.jobId, queued.jobId);
      assert.equal(first.counts.state, 'partial');
      assert.deepEqual(
        first.results.map((r) => r.status),
        ['failed', 'staged', 'needs_review'],
      );
      assert.equal(first.results[2].reason, 'conflicting_role');
      assert.equal(first.results[1].release.status, 'verified');
      assert.deepEqual(counts, { embed: 2, put: 2 });
      const id = first.results[0].itemId;
      await lotControl(scope, 'retry', first.jobId, id);
      const resumed = await run(mixed, 'resume', first.jobId);
      assert.equal(resumed.results[0].status, 'unchanged');
      assert.deepEqual(
        resumed.results[0].steps.map((s) => s.reused),
        [true, true, undefined],
      );
      assert.equal(resumed.results[1].attempts, 1);
      assert.equal(resumed.results[0].attempts, 2);
      assert.equal(resumed.results[1].release.id, first.results[1].release.id);
      assert.deepEqual(counts, { embed: 2, put: 2 });
      const reviewed = first.results[2].itemId;
      await assert.rejects(run([mixed[2]], 'revise', reviewed));
      await assert.rejects(run([rows[0]], 'revise', reviewed));
      const corrected = await run([rows[2]], 'revise', reviewed);
      assert.equal(corrected.results[0].revision, reviewed);
      assert.equal(corrected.results[0].release.status, 'verified');
      const badLink = await run([{ ...rows[2], sourceUrl: 'invalid' }]);
      assert.equal(badLink.counts.needsReview, 1);
      await assert.rejects(run([rows[1]], 'revise', badLink.results[0].itemId));
      const repaired = await run([rows[2]], 'revise', badLink.results[0].itemId);
      assert.equal(repaired.results[0].revision, badLink.results[0].itemId);
      const restarted = await run([rows[2]], 'resume', repaired.jobId);
      assert.equal(restarted.jobId, repaired.jobId);
      assert.equal(restarted.results[0].attempts, 1);
      const interrupted = await run([rows[3]], 'enqueue');
      const { openQueue } = await import('../../apps/ingestion/dist/queue-store.js');
      const queue = openQueue(scope.connection, 60, { allowLocal: false }, 'lot-batch-v1');
      try {
        const lost = await queue.claim(interrupted.jobId);
        await db.query(
          "UPDATE app.ingestion_items SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
          [lost.itemId],
        );
        const reclaimed = await run([rows[3]], 'resume', interrupted.jobId);
        assert.equal(reclaimed.results[0].attempts, 2);
        assert.equal(await queue.held(lost, async () => true), false);
      } finally {
        await queue.close();
      }
      const cancelled = await run([rows[4]], 'enqueue');
      await lotControl(scope, 'cancel', cancelled.jobId);
      assert.equal((await run([rows[4]])).counts.state, 'cancelled');
      assert.deepEqual(counts, { embed: 4, put: 4 });
      embedding.model = 'fixture-v2';
      const upgraded = await run([rows[0]]);
      assert.equal(upgraded.results[0].steps[0].reused, true);
      assert.equal(upgraded.results[0].steps[1].reused, false);
      assert.deepEqual(counts, { embed: 5, put: 5 });
      const pg = await db.query('SELECT output FROM app.ingestion_steps');
      assert.doesNotMatch(JSON.stringify(pg.rows), /孙定国|四尾|李某/u);
      t.diagnostic(
        'lost acknowledgement, expiry, correction, cancellation, model-only upgrade and original step reuse passed',
      );
    });
  },
);
test(
  'real feature decisions on the unlabelled public catalogue through the production lot graph',
  { skip: process.env.GARD_LIVE_LOT_AGENT !== '1' },
  async (t) => {
    await scratch(async (scope, db) => {
      const { backend, embedding, counts, records } = fixture();
      const { rows, parents } = await autumnSample();
      const data = {
        ...rows[0],
        passages: [
          { kind: 'description', quote: rows[0].passages.map((p) => p.quote).join('。') + '。' },
        ],
      };
      const env = { ...process.env };
      const run = () => lotBatch(scope, [data], parents, backend, embedding, env, 'stage');
      const first = await run();
      t.diagnostic(
        JSON.stringify({
          summary: first.counts,
          usage: first.usage,
          actions: first.actions.map((a) => [a.kind, a.operation, a.result]),
        }),
      );
      assert.equal(first.counts.failed, 1);
      assert.equal(counts.put, 1);
      const doc = Array.from(records.values())[0];
      const fs = doc.extraction.features;
      const expected = {
        dedicatee: /孙定国/u,
        provenance: /孙定国先生家属/u,
        quantity: /四尾/u,
        negation: /不画一笔水/u,
        age: /九十五岁/u,
      };
      const hits = Object.entries(expected).filter(([kind, match]) =>
        fs.some((f) => f.kind === kind && f.basis === 'fact' && match.test(f.value)),
      );
      t.diagnostic(
        JSON.stringify({
          expected: Object.keys(expected).length,
          supported: hits.map(([k]) => k),
          tags: fs.filter((f) => f.basis === 'inference').length,
        }),
      );
      assert.equal(hits.length, Object.keys(expected).length);
      assert.ok(!fs.some((f) => f.kind === 'depiction' && f.value.includes('水')));
      assert.equal(doc.artistName, '齐白石');
      assert.equal(doc.creationYear, undefined);
      assert.ok(first.actions.some((a) => a.kind === 'model' && a.result === 'ok'));
      await lotControl(scope, 'retry', first.jobId, first.results[0].itemId);
      const second = await run();
      assert.equal(second.results[0].release.status, 'verified');
      assert.deepEqual(second.usage, first.usage);
      const pg = await db.query('SELECT artifact FROM app.ingestion_actions');
      assert.doesNotMatch(JSON.stringify(pg.rows), /孙定国|四尾/u);
    });
  },
);
