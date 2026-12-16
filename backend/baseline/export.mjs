// Run from the root of the Node checkout after pnpm build. No source rows are saved.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { lotFingerprint, lotDocumentId } from '../../packages/contracts/dist/lots.js';
import { digest, readSnapshot } from '../../apps/ingestion/dist/queue-snapshot.js';

const { Client } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg');
const sha = (data) => createHash('sha256').update(data).digest('hex');
const save = (name, data) =>
  writeFileSync(new URL(name, import.meta.url), JSON.stringify(data, null, 2) + '\n');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const fixture = 'tests/fixtures/guardian-autumn-2026/';
const seed = 'apps/api/src/db/seeds/guardian-autumn-2026.json';
const lots = ['lots.json', 'painting-30.json'].flatMap((file) => read(fixture + file).lots);
const sources = [
  ...(await readSnapshot()).items.map((item) => item.sourceKey),
  ...lots.map((lot) => 'lot:' + lot.lotId),
].sort();
assert.equal(new Set(sources).size, 56);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const files = git(
  'ls-files',
  '--',
  'knowledge',
  'evals',
  'apps/api/src/db/seeds',
  'apps/api/drizzle',
  fixture,
  'apps/ingestion/docling',
  'pnpm-lock.yaml',
).split('\n');
const assets = Object.fromEntries(
  files.map((file) => {
    const bytes = readFileSync(file);
    return [
      file,
      sha(file.endsWith('.md') ? bytes.toString('utf8').replaceAll('\r\n', '\n') : bytes),
    ];
  }),
);

function vectors() {
  const row = {
    title: ' 有余图 ',
    artistName: ' 齐白石 ',
    itemCode: 2608,
    lotId: '1126060272',
    sessionId: 'gd-2026-cn006-008-024',
    eventId: 'gd-2026-cn006',
    sourceUrl: lots.find((lot) => lot.itemCode === 2608).sourceUrl,
    passages: [{ quote: '\uFEFF 𠮷🐟两尾鱼\r\n海　 水\r尾\u00a0', kind: 'description' }],
  };
  const quote = '🐟两尾鱼';
  const start = row.passages[0].quote.indexOf(quote);
  const feature = {
    quote,
    start,
    end: start + quote.length,
    kind: 'quantity',
    value: '两尾',
    basis: 'fact',
    passage: 0,
  };
  const enhanced = {
    ...row,
    creationYear: 1950,
    extraction: {
      features: [feature, { ...feature, kind: 'depiction' }],
      model: null,
      strategy: 'test',
    },
  };
  const input = {
    z: [null, true, 0, 1.25, 1e-7, 1e-6, 1e21],
    a: { '𠮷': 1, '\uE000': 2, 10: 3, 2: 4 },
    text: '甲\r\n乙',
  };
  const canonical = JSON.stringify(input, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return {
    lots: [row, enhanced].map((item, i) => {
      const embedding = i ? { model: 'test', dimensions: 3 } : null;
      const expected = lotFingerprint(item, embedding, sha);
      return { item, embedding, expected, id: lotDocumentId({ ...item, ...expected }) };
    }),
    chunk: { text: row.passages[0].quote, hash: digest(row.passages[0].quote.trim()) },
    action: {
      input,
      canonical,
      hash: digest(canonical),
      sortedHash: digest(JSON.parse(canonical)),
    },
  };
}

async function snapshot(root) {
  const env = parseEnv(readFileSync(join(root, '.env'), 'utf8'));
  const url = URL.parse(env.DATABASE_URL);
  if (
    !url ||
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    url.port !== '5433' ||
    url.pathname !== '/gard_agent' ||
    url.username !== 'gard_dev' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Unexpected daily database configuration');
  }
  const db = new Client({
    host: '127.0.0.1',
    port: 5433,
    database: 'gard_agent',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    options: '-c default_transaction_read_only=on -c statement_timeout=5000 -c timezone=UTC',
  });
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const asOf = (await db.query('select transaction_timestamp()::text as t')).rows[0].t;
    const keys = {
      auction_events: 'id',
      auctions: 'id',
      release_heads: 'source_key',
      release_versions: 'id',
    };
    const rows = {};
    for (const [table, key] of Object.entries(keys)) {
      const result = await db.query(
        'SELECT ' + key + ' AS key,to_jsonb(t)::text AS value FROM app.' + table + ' t ORDER BY 1',
      );
      rows[table] = Object.fromEntries(result.rows.map((r) => [r.key, sha(r.value)]));
    }
    assert.deepEqual(Object.keys(rows.auction_events), ['gd-2026-cn006']);
    assert.deepEqual(
      Object.keys(rows.auctions).sort(),
      read(seed)
        .map((x) => x.id)
        .sort(),
    );
    assert.deepEqual(Object.keys(rows.release_heads).sort(), sources);
    const live = (
      await db.query(
        "SELECT v.id FROM app.release_versions v JOIN app.release_heads h ON v.id=h.current_id AND v.source_key=h.source_key WHERE status='published' AND approved_at IS NOT NULL AND effective_at<=now() AND expires_at>now() ORDER BY v.id",
      )
    ).rows.map((r) => r.id);
    const shadow = {};
    for (const table of [
      'knowledge_sources',
      'knowledge_versions',
      'knowledge_index_refs',
      'ingestion_files',
    ]) {
      shadow[table] = (await db.query('SELECT count(*)::int AS n FROM app.' + table)).rows[0].n;
      assert.equal(shadow[table], 0, 'Review original materials before migrating');
    }
    const original = readFileSync(join(root, '.local', 'task033-lots.json'));
    await db.query('COMMIT');
    return {
      commit: git('rev-parse', 'node-v1.0'),
      asOf,
      assets,
      localOriginalSha256: sha(original),
      shadow,
      rows,
      live,
    };
  } finally {
    await db.end();
  }
}

const data = await snapshot(process.argv[2]);
if (process.argv[3] === '--record') {
  save('node.json', vectors());
  save('manifest.json', data);
} else {
  const expected = read(new URL('manifest.json', import.meta.url));
  assert.deepEqual({ ...data, asOf: expected.asOf }, expected);
  assert.deepEqual(vectors(), read(new URL('node.json', import.meta.url)));
}
console.log(
  data.asOf,
  Object.keys(data.assets).length,
  'assets',
  data.live.length,
  'live versions',
);
