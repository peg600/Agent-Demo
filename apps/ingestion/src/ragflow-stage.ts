import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, evaluate, segment } from './queue-snapshot.js';

const block = z.strictObject({
  location: z.string().regex(/^(?:page:[1-9]\d*|#\/(?:texts|tables)\/\d+)$/),
  text: z.string().max(100_000),
  chapter: z.string().min(1).max(300).optional(),
  headingLines: z.int().min(1).max(100).optional(),
});
export const parsedDocument = z.strictObject({
  format: z.enum(['pdf', 'docx']),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  blocks: z.array(block).min(1).max(100),
});

// The caller supplies source identity and applicability independently. No field
// from an uploaded document is used as a URL, a dataset ID or an approval.
export function inspectDocling(value: unknown) {
  const doc = parsedDocument.parse(value);
  const locations = new Set(doc.blocks.map((b) => b.location));
  if (
    locations.size !== doc.blocks.length ||
    doc.blocks.some((b, i) =>
      doc.format === 'pdf' ? b.location !== 'page:' + (i + 1) : !b.location.startsWith('#/'),
    )
  )
    throw new Error('Invalid document locations');
  const chunks = doc.blocks.map((b) => b.text);
  // Preserve a page or a paragraph/table as one unit. Long blocks need review.
  const quality = evaluate(chunks, segment(chunks, 'schedule'));
  return { ...doc, quality };
}

export const id = z.string().regex(/^[a-z0-9_-]{1,100}$/i);
export const datasetSchema = z.object({ id, name: z.string() });
export const documentSchema = z.object({ id, dataset_id: id });
export const chunkSchema = z.object({
  id,
  dataset_id: id,
  document_id: id,
  content: z.string(),
  available: z.boolean().optional(),
});
export type Candidate = {
  datasetId: string;
  documentId: string;
  digest: string;
  locations: { chunkId: string; location: string; hash: string; chapter?: string | undefined }[];
};
type Sink = { stage(value: unknown): Promise<Candidate> };

export function localRagflow(
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
) {
  const key = env.RAGFLOW_API_KEY;
  if (!key || env.RAGFLOW_BASE_URL?.replace(/\/$/, '') !== 'http://127.0.0.1:8080')
    throw new Error('Local RAGFlow integration is disabled');
  const base = 'http://127.0.0.1:8080/api/v1/datasets';
  async function api(method: 'POST' | 'GET' | 'DELETE', suffix: string, body?: object) {
    const timeout = AbortSignal.timeout(30000);
    const r = await fetcher(
      suffix === '/retrieval' ? 'http://127.0.0.1:8080/api/v1/retrieval' : base + suffix,
      {
        method,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
        // Always finish acquiring an ID or cleaning up, even if the caller aborts.
        signal: method === 'DELETE' || suffix === '' ? timeout : AbortSignal.any([timeout, signal]),
      },
    );
    if (!r.ok) throw new Error('RAGFlow HTTP ' + r.status);
    const response = z.object({ code: z.literal(0), data: z.unknown() }).safeParse(await r.json());
    if (!response.success) throw new Error('RAGFlow operation failed');
    return response.data.data;
  }
  return api;
}

// Local integration host only. Keep all writes in a new, disposable dataset.
// There is deliberately no "publish" method or caller-selected collection.
export async function withTestDataset<T>(
  run: (sink: Sink) => Promise<T>,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
) {
  if (env.GARD_LIVE_DOCLING !== '1') throw new Error('Local RAGFlow integration is disabled');
  const api = localRagflow(signal, env, fetcher);
  signal.throwIfAborted();
  const name = 'gard-e2e-docling-' + randomUUID();
  const dataset = datasetSchema.parse(
    await api('POST', '', {
      name,
      language: 'Chinese',
      permission: 'me',
      embedding_model: 'Qwen/Qwen3-Embedding-0.6B@Builtin',
      parse_type: 1,
      parser_id: 'general',
    }),
  );
  const datasetId = dataset.id;
  if (
    dataset.name !== name ||
    env.RAGFLOW_DATASET_IDS?.split(',').some((i) => i.trim() === datasetId)
  )
    throw new Error('Dataset is not isolated');
  const documents = '/' + datasetId + '/documents';
  async function stage(value: unknown) {
    signal.throwIfAborted();
    const doc = inspectDocling(value);
    if (doc.quality.issues.length) throw new Error('Document needs review');
    const created = documentSchema.parse(
      await api('POST', documents + '?type=empty', {
        name: doc.format + '-' + doc.digest + '.txt',
      }),
    );
    if (created.dataset_id !== datasetId) throw new Error('Wrong dataset');
    const path = documents + '/' + created.id + '/chunks';
    const locations: Candidate['locations'] = [];
    for (const part of doc.blocks) {
      const { chunk } = z
        .object({ chunk: chunkSchema })
        .parse(await api('POST', path, { content: part.text }));
      if (
        chunk.dataset_id !== datasetId ||
        chunk.document_id !== created.id ||
        chunk.content !== part.text
      )
        throw new Error('Written chunk differs from source');
      locations.push({ chunkId: chunk.id, location: part.location, hash: digest(part.text) });
    }
    const { chunks } = z
      .object({ chunks: z.array(chunkSchema).max(100) })
      .parse(await api('GET', path + '?page_size=100'));
    if (
      chunks.length !== locations.length ||
      new Set(locations.map((l) => l.chunkId)).size !== locations.length ||
      !locations.every((ref) =>
        chunks.some(
          (c) =>
            c.id === ref.chunkId &&
            c.document_id === created.id &&
            c.dataset_id === datasetId &&
            c.available !== false &&
            digest(c.content) === ref.hash,
        ),
      )
    )
      throw new Error('Candidate readback failed');
    return { datasetId, documentId: created.id, digest: doc.digest, locations };
  }
  async function cleanup() {
    const result = await api('DELETE', '', { ids: [datasetId] });
    if (!z.object({ success_count: z.literal(1) }).safeParse(result).success)
      throw new Error('Temporary RAGFlow dataset cleanup failed: ' + name);
  }
  let result: T;
  try {
    signal.throwIfAborted();
    result = await run({ stage });
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Probe and cleanup failed: ' + name, {
        cause: cleanupError,
      });
    }
    throw error;
  }
  await cleanup();
  return result;
}
