import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { lotFingerprint, lotRowSchema } from '../packages/contracts/dist/index.js';
import { checksum } from './guardian-painting-batch.mjs';
import manifest from '../tests/fixtures/guardian-autumn-2026/painting-30.json' with { type: 'json' };
import gold from '../tests/fixtures/guardian-autumn-2026/lot-retrieval-gold.json' with { type: 'json' };

export function quality(order, relevant, k) {
  const truth = new Set(relevant);
  if (!truth.size || truth.size !== relevant.length || !Number.isSafeInteger(k) || k < 1)
    throw Error('Invalid benchmark');
  const ids = [...new Set(order)].slice(0, k);
  const dcg = (values) =>
    values.reduce((total, id, index) => total + (truth.has(id) ? 1 / Math.log2(index + 2) : 0), 0);
  return {
    recall: ids.filter((id) => truth.has(id)).length / truth.size,
    ndcg: dcg(ids) / dcg(relevant.slice(0, k)),
  };
}
function cosine(a, b) {
  if (a.length !== b.length) throw Error('Dimension mismatch');
  const dot = (x, y) => x.reduce((n, v, i) => n + v * y[i], 0);
  const value = dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
  if (!Number.isFinite(value)) throw Error('Invalid embedding');
  return value;
}
function sort(scores) {
  return [...scores].sort(([a, v], [b, w]) => w - v || a.localeCompare(b)).map(([id]) => id);
}
function rrf(...channels) {
  const scores = new Map();
  for (const channel of channels)
    channel.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i)));
  return sort(scores);
}
export async function corpus(path) {
  const { autumnSample } = await import('../apps/ingestion/dist/lots-sample.js');
  const { rows } = await autumnSample();
  const batch = JSON.parse(await readFile(path, 'utf8')).map((r) => lotRowSchema.parse(r));
  const expected = new Map(manifest.lots.map((l) => [l.lotId, l.sha256]));
  if (batch.length !== expected.size || batch.some((r) => checksum(r) !== expected.get(r.lotId)))
    throw Error('Use the reviewed autumn catalogue');
  const records = new Map();
  for (const row of [...rows, ...batch]) {
    const { artwork, catalogueText } = lotFingerprint(row, undefined, checksum);
    const background = row.passages
      .filter((p) => ['inscription', 'dedicatee', 'seal', 'provenance'].includes(p.kind))
      .map((p) => p.quote)
      .join('\n');
    const full = [row.artistName, row.title, catalogueText].join('\n');
    records.set(row.lotId, {
      lotId: row.lotId,
      title: row.title,
      full,
      artwork,
      catalogueText,
      background,
    });
  }
  if (records.size !== 35 || gold.some((q) => q.relevant.some((id) => !records.has(id))))
    throw Error('Incomplete benchmark');
  return records;
}
export async function evaluate(records, provider, k = 5) {
  const vectors = new Map();
  const embed = async (text) => {
    if (!vectors.has(text))
      vectors.set(text, await provider.embed(text, AbortSignal.timeout(30000)));
    return vectors.get(text);
  };
  const types = ['full', 'artwork', 'background'];
  const models = Object.fromEntries(types.map((t) => [t, new Map()]));
  for (const [id, doc] of records)
    for (const type of types) if (doc[type]) models[type].set(id, await embed(doc[type]));
  const results = [];
  for (const { query, relevant } of gold) {
    const q = await embed(query);
    const ranking = (field) => sort([...models[field]].map(([id, v]) => [id, cosine(v, q)]));
    const lexical = await provider.lexical(query);
    const whole = ranking('full'),
      art = ranking('artwork'),
      context = ranking('background');
    const hybrid = rrf(art, lexical);
    const withBackground = rrf(art, lexical, context);
    const candidates = hybrid.slice(0, 10);
    const reranked = (
      await provider.rerank(
        query,
        candidates.map((id) => records.get(id).full),
      )
    ).map((i) => candidates[i]);
    const orders = { whole, hybrid, withBackground, reranked };
    results.push({
      query,
      relevant,
      methods: Object.fromEntries(
        Object.entries(orders).map(([name, order]) => [
          name,
          { ...quality(order, relevant, k), top: order.slice(0, k) },
        ]),
      ),
    });
  }
  const means = Object.fromEntries(
    Object.keys(results[0].methods).map((name) => {
      const mean = (metric) =>
        results.reduce((sum, r) => sum + r.methods[name][metric], 0) / results.length;
      return [name, { recall: mean('recall'), ndcg: mean('ndcg') }];
    }),
  );
  return {
    k,
    items: records.size,
    queries: results.length,
    vectors: vectors.size,
    backgroundItems: models.background.size,
    means,
    results,
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.env.GARD_LIVE_LOT_EVAL !== '1')
    throw Error('Set GARD_LIVE_LOT_EVAL=1 for the local isolated comparison');
  const { withLotBenchmark } = await import('../apps/ingestion/dist/lot-local.js');
  const records = await corpus(
    process.argv[2] ?? new URL('../.local/task033-lots.json', import.meta.url),
  );
  const report = await withLotBenchmark([...records.values()], (p) => evaluate(records, p));
  console.log(JSON.stringify(report));
}
