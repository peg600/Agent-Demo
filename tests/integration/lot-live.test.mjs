import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLotSearch } from '../../apps/api/dist/adapters/lot-search.js';
import { autumnSample } from '../../apps/ingestion/dist/lots-sample.js';
import { lotCandidateMapping, stageLots } from '../../apps/ingestion/dist/lots.js';

// Explicit opt-in only. Keep both services on their existing Docker network.
const root = fileURLToPath(new URL('../../', import.meta.url));
function docker(args, body, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      args,
      { cwd: root, windowsHide: true, timeout: 35_000, signal },
      (error, stdout) => {
        if (error) reject(new Error('Local Compose request failed'));
        else resolve(stdout.trim());
      },
    );
    child.stdin.on('error', () => reject(new Error('Compose input failed')));
    child.stdin.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function localService(service) {
  const id = await docker([
    'compose',
    '-p',
    'gard-local',
    '-f',
    'compose.yaml',
    'ps',
    '-q',
    service,
  ]);
  assert.ok(/^[a-f0-9]{64}$/.test(id), `Expected one running ${service} container`);
  // Only the ES container expands its own credential. Neither documents nor
  // search parameters are interpolated into shell commands.
  const curl =
    service === 'es01'
      ? ['sh', '-c', 'exec curl -q -u "elastic:$ELASTIC_PASSWORD" "$@"', 'curl']
      : ['curl', '-q'];
  const port = service === 'es01' ? 9200 : 80;
  return async (method, path, body, signal) => {
    const response = await docker(
      [
        'exec',
        '-i',
        id,
        ...curl,
        '--noproxy',
        '*',
        '-sS',
        '--max-time',
        '25',
        '-X',
        method,
        '-w',
        '\\n%{http_code}',
        ...(body === undefined
          ? []
          : ['-H', 'Content-Type: application/json', '--data-binary', '@-']),
        `http://127.0.0.1:${port}/${path}`,
      ],
      body,
      signal,
    );
    const status = Number(response.slice(-3));
    const data = JSON.parse(response.slice(0, -3));
    if (status === 404 && method === 'GET' && data.found === false) return null;
    if (status < 200 || status >= 300)
      throw new Error(
        `${service} ${method} ${path} returned ${status}: ${data.error?.type ?? 'request failed'}`,
      );
    return data;
  };
}

test(
  'round-trips the autumn sample through a temporary ES index and the configured TEI model',
  { skip: process.env.GARD_LIVE_LOTS !== '1' && 'Set GARD_LIVE_LOTS=1 to use local Docker' },
  async (t) => {
    const endpoint = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
    if (!/^(npipe|unix):\/\//.test(endpoint) || process.env.DOCKER_HOST)
      throw new Error('Use a local Docker Desktop context without a host override');
    const [es, tei] = await Promise.all([localService('es01'), localService('tei')]);
    const { model_id: model } = await tei('GET', 'info');
    assert.equal(model, 'Qwen/Qwen3-Embedding-0.6B');
    let embeddings = 0;
    const embedding = {
      model,
      dimensions: 1024,
      async embed(text, signal) {
        embeddings++;
        const [vector] = await tei('POST', 'embed', { inputs: [text], truncate: false }, signal);
        return vector;
      },
    };
    const { rows, parents } = await autumnSample();
    assert.equal(rows.length, 5);
    const { mappings, index: candidate } = lotCandidateMapping(embedding.dimensions);
    const index = 'gard_e2e_lots_' + randomUUID();
    const alias = index + '_read';
    const created = await es('PUT', index, {
      settings: { number_of_shards: 1, number_of_replicas: 0 },
      mappings,
      aliases: { [alias]: { is_write_index: false } },
    });
    assert.equal(created.index, index);
    t.after(async () => {
      const deleted = await es('DELETE', index);
      assert.equal(deleted.acknowledged, true);
    });
    assert.equal(created.acknowledged, true);

    const store = {
      async get(target, id, signal) {
        assert.equal(target, candidate);
        const hit = await es('GET', `${index}/_doc/${encodeURIComponent(id)}`, undefined, signal);
        return hit?._source ?? null;
      },
      async put(target, id, doc, signal) {
        assert.equal(target, candidate);
        const written = await es('PUT', `${index}/_create/${encodeURIComponent(id)}`, doc, signal);
        assert.equal(written.result, 'created');
      },
    };
    const signal = t.signal;
    const stage = () => stageLots(rows, parents, store, signal, embedding);
    const first = await stage();
    assert.deepEqual(
      first.map((r) => r.status),
      Array(5).fill('staged'),
    );
    assert.equal(embeddings, 5);
    const repeated = await stage();
    assert.deepEqual(
      repeated.map((r) => r.status),
      Array(5).fill('unchanged'),
    );
    assert.equal(embeddings, 5);
    await es('POST', index + '/_refresh');
    assert.equal((await es('GET', alias + '/_count')).count, 5);

    // A test-only release snapshot exercises both checks around each real
    // search. Nothing is published to the live catalogue or its read alias.
    let active = [];
    const search = createLotSearch(
      {
        active: async () => active,
        async search(target, body, signal) {
          assert.equal(target, 'auction_lots_read');
          return es('POST', alias + '/_search', body, signal);
        },
      },
      embedding,
    );
    const match = { artistName: '齐白石', title: '有余图' };
    assert.deepEqual(await search.search(match, signal), []);
    active = first.map((r) => r.ref);
    const located = await search.locate(match, signal);
    assert.equal(located.outcome, 'selected');
    assert.equal(located.lot.itemCode, 2608);
    const ref = active.find((r) => r.lotId === located.lot.lotId);
    assert.equal(ref.recordVersion, located.lot.recordVersion);
    const detail = await search.detail(ref, signal);
    assert.equal(detail.recordVersion, ref.recordVersion);
    assert.deepEqual(detail.passages, rows.find((row) => row.lotId === ref.lotId).passages);
    const text = await search.search({ text: '孙定国' }, signal);
    assert.deepEqual(
      text.map((item) => item.lotId),
      [ref.lotId],
    );
    const hybrid = await search.search({ semanticText: '游鱼四尾' }, signal);
    assert.equal(hybrid[0].lotId, ref.lotId);
    // Only one fixture mentions fish. The other four must have arrived via
    // script_score, even when the text channel is also enabled.
    assert.deepEqual(
      new Set(hybrid.map((item) => item.lotId)),
      new Set(rows.map((row) => row.lotId)),
    );
    assert.equal(embeddings, 6);
    const similar = await search.similar(ref, {}, signal);
    assert.equal(similar.length, 4);
    assert.ok(similar.every((item) => item.lotId !== ref.lotId));
    assert.equal(embeddings, 6);
    const remaining = rows.find((row) => row.lotId !== ref.lotId);
    const restricted = await search.search(
      { semanticText: '游鱼四尾', sessionId: remaining.sessionId },
      signal,
    );
    assert.deepEqual(
      restricted.map((item) => item.lotId),
      [remaining.lotId],
    );
    active = active.filter((item) => item.lotId !== ref.lotId);
    assert.equal(await search.detail(ref, signal), null);
    assert.deepEqual(await search.search(match, signal), []);
    assert.equal((await es('GET', alias + '/_count')).count, 5);
    assert.equal(embeddings, 7);
    t.diagnostic(`${model}: 5 staged, 5 unchanged, 2 query embeddings, 4 similar, 1 withdrawn`);
  },
);

test(
  'release, find, withdraw and clean up lots through the real CLI and online tool',
  {
    skip: process.env.GARD_LIVE_LOT_RELEASES !== '1',
  },
  async (t) => {
    const endpoint = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
    assert.ok(/^(npipe|unix):\/\//.test(endpoint) && !process.env.DOCKER_HOST);
    const service = await localService('es01');
    const { lotCommand } = await import('../../apps/ingestion/dist/lot-cli.js');
    const { inventoryNames } = await import('../../apps/ingestion/dist/lot-local.js');
    const { createOnlineLots } = await import('../../apps/api/dist/adapters/lot-client.js');
    const { createAuctionRepository } =
      await import('../../apps/api/dist/repositories/auction-repository.js');
    const { executeReadTask } = await import('../../apps/api/dist/agent/read-task.js');
    const api = createRequire(new URL('../../apps/api/package.json', import.meta.url));
    const { Client } = api('pg');
    const url = URL.parse(process.env.DATABASE_URL);
    assert.ok(url?.hostname === '127.0.0.1' && url.port === '5433' && !url.search && !url.hash);
    url.pathname = '/postgres';
    const admin = new Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
    const name = 'gard_e2e_lots_' + randomUUID().replaceAll('-', '');
    url.pathname = '/' + name;
    const target = isolatedDatabase(url.href);
    const { index, alias } = inventoryNames(target);
    assert.equal(index, name + '_lots');
    const run = (...args) => lotCommand(args, { GARD_E2E_DATABASE_URL: target });
    await admin.connect();
    try {
      await admin.query('CREATE DATABASE ' + name);
      try {
        const db = new Client({ connectionString: target });
        await db.connect();
        try {
          const { drizzle } = api('drizzle-orm/node-postgres');
          const { migrate } = api('drizzle-orm/node-postgres/migrator');
          await migrate(drizzle(db), { migrationsFolder: 'apps/api/drizzle' });
          await new Promise((resolve, reject) =>
            execFile(
              process.execPath,
              ['apps/api/dist/db/sync-guardian.js'],
              { cwd: root, env: { ...process.env, DATABASE_URL: target }, windowsHide: true },
              (err) => (err ? reject(Error('Seed failed')) : resolve()),
            ),
          );
        } finally {
          await db.end();
        }
        const tei = await localService('tei');
        const lots = createOnlineLots(
          { LOT_SEARCH_ENABLED: 'true', LOT_ES_ANONYMOUS: 'true', DATABASE_URL: target },
          async (url, options) => {
            const body = JSON.parse(options.body);
            assert.ok(
              url === 'http://es01:9200/auction_lots_read/_search' || url === 'http://tei:80/embed',
            );
            return Response.json(
              url.endsWith('/embed')
                ? await tei('POST', 'embed', body, options.signal)
                : await service('POST', alias + '/_search', body, options.signal),
            );
          },
        );
        const auctions = createAuctionRepository(() => target);
        const { signal } = t;
        const ask = (lot, question = '齐白石《有余图》') =>
          executeReadTask(
            { lots, auctions },
            {
              taskId: 'lookup',
              type: 'auction',
              question,
              schemaVersion: 2,
              dependsOn: [],
              arguments: {
                q: null,
                city: null,
                category: null,
                status: null,
                dateFrom: null,
                dateTo: null,
                recommend: false,
                lot,
              },
            },
            [],
            { signal },
          );
        try {
          const { daemonState } = await import('../../apps/ingestion/dist/daemon.js');
          const state = daemonState(target);
          await state.setPause(true);
          const queued = await run('stage', 'sample');
          assert.equal(queued.counts.queued, 5);
          assert.equal(queued.actions.length, 0);
          assert.equal((await run('status', queued.jobId)).counts.staged, 0);
          await state.setPause(false);
          const staged = await run('resume', queued.jobId, 'sample');
          assert.equal(staged.jobId, queued.jobId);
          assert.equal(staged.metrics.processed, 5);
          assert.equal(staged.metrics.failedRate, 0);
          t.diagnostic(JSON.stringify({ paused: 5, resumed: 5, metrics: staged.metrics }));
          assert.deepEqual(
            staged.results.map((r) => r.status),
            Array(5).fill('staged'),
          );
          const ids = staged.results.map((r) => r.release.id);
          const query = { mode: 'detail', artistName: '齐白石', title: '有余图' };
          assert.equal((await ask(query)).outcome, 'no_match');
          await assert.rejects(run('publish', ids[0]));
          await run('approve', ...ids);
          assert.equal((await ask(query)).outcome, 'no_match');
          await run('publish', ...ids);
          const found = await ask(query);
          assert.equal(found.outcome, 'answered');
          assert.match(found.answer, /上款“定国同志”即孙定国/u);
          assert.equal(found.data.lots[0].itemCode, 2608);
          assert.equal(found.data.sessions[0].sessionId, found.data.lots[0].sessionId);
          const fish = await ask(query, '齐白石《有余图》画了几条鱼？');
          assert.match(fish.answer, /游鱼四尾/u);
          assert.match(fish.answer, /不画一笔水/u);
          const provenance = await ask(query, '齐白石《有余图》来自谁家属？');
          assert.match(provenance.answer, /直接征集自孙定国先生家属/u);
          const similar = await ask({ ...query, mode: 'similar' });
          assert.equal(similar.data.lots.length, 4);
          const omit = similar.data.lots[0].itemCode;
          const filtered = await ask(
            { ...query, mode: 'similar', similarityText: '水墨写意风格', excludeItemCodes: [omit] },
            '找笔墨风格相似的，排除图录号' + omit,
          );
          assert.equal(filtered.data.lots.length, 3);
          assert.ok(filtered.data.lots.every((l) => l.itemCode !== omit && l.itemCode !== 2608));
          const recommended = await ask({ mode: 'recommend', semanticText: '游鱼四尾' });
          assert.equal(recommended.data.lots[0].itemCode, 2608);
          const again = await run('stage', 'sample');
          assert.deepEqual(
            again.results.map((r) => r.status),
            Array(5).fill('unchanged'),
          );
          assert.deepEqual(
            again.results.map((r) => r.release.id),
            ids,
          );
          // A metadata-only update should not alter the other four records.
          const folder = await mkdtemp(join(tmpdir(), 'gard-lot-'));
          const path = join(folder, 'revised.json');
          const { rows } = await autumnSample();
          const revised = {
            ...rows[0],
            passages: rows[0].passages.filter((p) => p.kind !== 'provenance'),
          };
          let next;
          try {
            await writeFile(path, JSON.stringify([revised]));
            const batch = await run('stage', path);
            next = batch.results[0].release.id;
            assert.notEqual(next, ids[0]);
          } finally {
            await unlink(path);
            await rmdir(folder);
          }
          await run('approve', next);
          assert.match((await ask(query)).answer, /直接征集/u);
          await run('publish', next);
          assert.doesNotMatch((await ask(query)).answer, /直接征集/u);
          assert.equal((await run('withdraw', ids[0])).results[0].changed, false);
          await assert.rejects(run('publish', ids[0]));
          assert.equal((await ask(query)).outcome, 'answered');
          await run('withdraw', next);
          assert.equal((await ask(query)).outcome, 'no_match');
          assert.equal((await service('GET', alias + '/_count')).count, 6);
          assert.equal((await run('cleanup')).cleaned, 2);
          assert.equal((await run('cleanup')).cleaned, 0);
          await service('POST', index + '/_refresh');
          assert.equal((await service('GET', alias + '/_count')).count, 4);
          t.diagnostic(
            '5 published, 5 idempotent restages, 1 detail, 4 similar, 1 semantic recommendation, 1 replacement, stale publication rejected, withdrawal before cleanup',
          );
        } finally {
          await Promise.all([lots.close(), auctions.close()]);
          const indices = await service('GET', '_cat/indices/' + index + '?format=json&h=index');
          if (indices.length) {
            assert.deepEqual(indices, [{ index }]);
            assert.equal((await service('DELETE', index)).acknowledged, true);
          }
        }
      } finally {
        await admin.query('DROP DATABASE ' + name);
      }
    } finally {
      await admin.end();
    }
  },
);
