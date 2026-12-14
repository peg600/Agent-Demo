import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { sourceManifestSchema } from '@gard/contracts';
import { z } from 'zod';
import { digest } from './queue-snapshot.js';
import {
  chunkSchema,
  datasetSchema,
  documentSchema,
  id,
  localRagflow,
  type Candidate,
  type inspectDocling,
} from './ragflow-stage.js';
import { planShadow } from './source-plan.js';
import type { Release, Releases } from './releases.js';

type Api = ReturnType<typeof localRagflow>;
type Ref = Pick<Candidate, 'documentId' | 'datasetId'>;
type Indexed = z.infer<typeof chunkSchema>;
const strategy = 'docling-text-2.158.0+parse-7.29.1-v1';
export const fileStrategy = strategy;
const embedding = 'Qwen/Qwen3-Embedding-0.6B@Builtin';
const locations = z
  .array(z.strictObject({ chunkId: id, location: z.string(), hash: z.string() }))
  .min(1)
  .max(100);
function path(ref: Ref) {
  return '/' + id.parse(ref.datasetId) + '/documents/' + id.parse(ref.documentId) + '/chunks';
}
async function readChunks(api: Api, ref: Ref) {
  const { chunks } = z
    .object({ chunks: z.array(chunkSchema).max(100), total: z.number().int().max(100).optional() })
    .parse(await api('GET', path(ref) + '?page_size=100'));
  if (
    chunks.some(
      (c) =>
        c.dataset_id !== ref.datasetId || c.document_id !== ref.documentId || c.available === false,
    ) ||
    new Set(chunks.map((c) => c.id)).size !== chunks.length
  )
    throw new Error('Unreadable chunk');
  return chunks;
}
function compare(expected: Candidate['locations'], actual: Indexed[]) {
  if (
    actual.length !== expected.length ||
    new Set(expected.map((l) => l.chunkId)).size !== expected.length ||
    !expected.every((ref) =>
      actual.some((c) => c.id === ref.chunkId && digest(c.content.trim()) === ref.hash),
    )
  )
    throw new Error('Chunk drift');
}

function ownedDatasetName(itemId: string) {
  return 'gard-docling-' + z.uuid().parse(itemId);
}
async function findDataset(api: Api, itemId: string) {
  const name = ownedDatasetName(itemId);
  const datasets = z.array(datasetSchema).parse(await api('GET', '?name=' + name));
  if (datasets.length > 1 || datasets.some((d) => d.name !== name))
    throw new Error('Ambiguous dataset');
  return datasets[0];
}

// Names are deterministic for one persisted queue item. On timeout, reconcile
// the dataset, document and already indexed blocks before writing anything.
export async function indexDocument(
  doc: ReturnType<typeof inspectDocling>,
  itemId: string,
  recorded: string | null,
  save: (id: string) => Promise<boolean>,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Candidate> {
  if (doc.quality.issues.length) throw new Error('Review required');
  const api = localRagflow(signal, env);
  const name = ownedDatasetName(itemId);
  const prior = await findDataset(api, itemId);
  if (recorded && prior?.id !== recorded) throw new Error('Dataset changed');
  const dataset =
    prior ??
    datasetSchema.parse(
      await api('POST', '', {
        name,
        language: 'Chinese',
        permission: 'me',
        embedding_model: embedding,
        parse_type: 1,
        parser_id: 'general',
      }),
    );
  const datasetId = dataset.id;
  if (
    dataset.name !== name ||
    env.RAGFLOW_DATASET_IDS?.split(',').some((x) => x.trim() === datasetId) ||
    !(await save(datasetId))
  )
    throw new Error('Invalid dataset reservation');
  const documents = '/' + datasetId + '/documents';
  const docName = doc.digest + '.txt';
  const existing = z
    .object({
      total: z.number().int().min(0).max(1),
      docs: z.array(documentSchema.extend({ name: z.literal(docName) })).max(1),
    })
    .parse(await api('GET', documents + '?page_size=2'));
  if (existing.total !== existing.docs.length) throw new Error('Unknown document');
  const created =
    existing.docs[0] ??
    documentSchema.parse(await api('POST', documents + '?type=empty', { name: docName }));
  if (created.dataset_id !== datasetId) throw new Error('Dataset mismatch');
  const ref = { datasetId, documentId: created.id };
  const chunks = existing.total ? await readChunks(api, ref) : [];
  const indexed: Candidate['locations'] = [];
  for (const block of doc.blocks) {
    signal.throwIfAborted();
    const seen = chunks.find((c) => c.content.trim() === block.text);
    const chunk =
      seen ??
      z.object({ chunk: chunkSchema }).parse(await api('POST', path(ref), { content: block.text }))
        .chunk;
    if (
      chunk.dataset_id !== datasetId ||
      chunk.document_id !== ref.documentId ||
      chunk.content.trim() !== block.text
    )
      throw new Error('Wrong block');
    indexed.push({ chunkId: chunk.id, location: block.location, hash: digest(block.text) });
  }
  compare(indexed, await readChunks(api, ref));
  return { ...ref, locations: indexed, digest: doc.digest };
}

export async function verifyDocument(
  row: Release,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (row.kind !== 'document') throw new Error('Wrong release kind');
  const ref = sourceManifestSchema.parse({ sources: [row.ref] }).sources[0]!;
  const expected = z.object({ locations }).parse(row.metadata).locations;
  const api = localRagflow(signal, env);
  const actual = await readChunks(api, ref);
  compare(expected, actual);
  const { chunks } = z
    .object({ chunks: z.array(chunkSchema.extend({ similarity: z.number().finite() })) })
    .parse(
      await api('POST', '/retrieval', {
        question: actual[0]!.content.slice(0, 180),
        dataset_ids: [ref.datasetId],
        document_ids: [ref.documentId],
        page: 1,
        page_size: 10,
        similarity_threshold: 0.2,
        keywords_similarity_weight: 0.7,
        highlight: false,
        include_knowledge_compilation: false,
      }),
    );
  if (
    !chunks.length ||
    !chunks.every(
      (c) =>
        c.document_id === ref.documentId &&
        c.dataset_id === ref.datasetId &&
        expected.some((l) => l.chunkId === c.id && l.hash === digest(c.content.trim())),
    ) ||
    !chunks.some((c) => c.similarity >= 0.2 && c.id === actual[0]!.id)
  )
    throw new Error('Retrieval probe failed');
}

export async function verifyCandidate(
  row: Release,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
) {
  for (let i = 0; ; i++) {
    try {
      return await verifyDocument(row, signal, env);
    } catch (error) {
      if (i >= 3 || signal.aborted) throw error;
      await wait(500, undefined, { signal });
    }
  }
}

export async function disposeDataset(
  itemId: string,
  datasetId: string | null,
  env: NodeJS.ProcessEnv = process.env,
) {
  const api = localRagflow(AbortSignal.timeout(35000), env);
  const owned = await findDataset(api, itemId);
  if (!owned) return;
  if (
    !datasetId ||
    owned.id !== datasetId ||
    env.RAGFLOW_DATASET_IDS?.split(',').some((x) => x.trim() === datasetId)
  )
    throw new Error('Refuse unmanaged dataset');
  z.object({ success_count: z.literal(1) }).parse(await api('DELETE', '', { ids: [owned.id] }));
}

export async function disposeDocument(row: Release, env: NodeJS.ProcessEnv = process.env) {
  if (row.kind !== 'document') throw new Error('Wrong release kind');
  const { itemId } = z.object({ itemId: z.uuid().optional() }).parse(row.metadata);
  // Bootstrap sources predate this worker and are never physically deleted.
  if (!itemId) return;
  await disposeDataset(itemId, z.object({ datasetId: id }).parse(row.ref).datasetId, env);
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
export async function bootstrapKnowledge(releases: Releases, env: NodeJS.ProcessEnv = process.env) {
  const manifest = sourceManifestSchema.parse(
    JSON.parse(await readFile(root + 'knowledge/sources.local.json', 'utf8')),
  );
  const snapshot = JSON.parse(await readFile(root + 'knowledge/guardian-2026-12-06.json', 'utf8'));
  if (digest(snapshot) !== 'c8ff45bcb04d72c93c27fd651ea7bfc857c5cd5c326e58d994073a3dd86979fa')
    throw new Error('Unreviewed snapshot');
  const { rows, report } = planShadow(manifest, snapshot, new Date());
  const api = localRagflow(AbortSignal.timeout(120000), env);
  const items = [];
  for (const [index, row] of rows.entries()) {
    const source = manifest.sources[index]!;
    if (!source.approved) continue;
    if (!env.RAGFLOW_DATASET_IDS?.split(',').some((x) => x.trim() === row.dataset_id))
      throw new Error('Unconfigured dataset');
    const actual = await readChunks(api, source);
    const original: string[] = snapshot.documents[Number(row.source_ref.split('/').at(-1))].chunks;
    const indexed = original.map((text, i) => {
      const chunk = actual.find((c) => c.content.trim() === text.trim());
      if (!chunk) throw new Error('Unmatched snapshot clause');
      return {
        chunkId: chunk.id,
        location: row.source_ref + '/chunks/' + i,
        hash: digest(text.trim()),
      };
    });
    compare(indexed, actual);
    items.push({
      sourceKey: row.source_key,
      source,
      metadata: {
        locations: indexed,
        shadow: row.version_id,
        strategy: row.strategy_version,
        embedding: row.model_version,
      },
    });
  }
  return { ...report, ...(await releases.bootstrap(items)) };
}
