import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { z } from 'zod';
import { AgentError, bounded, checkAbort, integerSetting } from '../agent/errors.js';
import { recordOperation } from './tracing.js';
import {
  fromDatabase,
  matchesRelease,
  publishedDocuments,
  type ReleasedManifest,
} from './knowledge-releases.js';

import {
  sourceManifestSchema,
  type AnswerSource,
  type SourceManifest,
  type KnowledgeScope,
} from '@gard/contracts';
export { sourceManifestSchema, type SourceManifest } from '@gard/contracts';
export type KnowledgeChunk = AnswerSource & {
  text: string;
  score: number;
  scope?: KnowledgeScope | undefined;
};
export type PolicyScope = Extract<KnowledgeScope, { kind: 'session' }>;
export interface KnowledgeRetriever {
  retrieve(question: string, signal: AbortSignal, scope?: PolicyScope): Promise<KnowledgeChunk[]>;
  context?(
    anchor: KnowledgeChunk,
    signal: AbortSignal,
    scope?: PolicyScope,
  ): Promise<KnowledgeChunk[]>;
  current?(
    sources: readonly AnswerSource[],
    signal: AbortSignal,
    scope?: PolicyScope,
  ): Promise<boolean>;
}

// Existing unscoped documents remain useful for general questions only.
export function appliesTo(scope: KnowledgeScope | undefined, target?: PolicyScope) {
  if (!target) return !scope || scope.kind === 'general' || scope.kind === 'unknown';
  // An event announcement can contain exceptions for particular sessions.
  // Until passage-level applicability is available, require an exact session.
  return (
    scope?.kind === 'session' &&
    scope.eventId === target.eventId &&
    scope.sessionId === target.sessionId
  );
}
function eligible(
  source: SourceManifest['sources'][number],
  datasets: string[],
  now: Date,
  target?: PolicyScope,
) {
  return (
    source.approved &&
    datasets.includes(source.datasetId) &&
    new Date(source.effectiveAt) <= now &&
    new Date(source.expiresAt) > now &&
    appliesTo(source.scope, target)
  );
}
const responseSchema = z.object({
  code: z.number(),
  data: z
    .object({
      chunks: z
        .array(
          z.object({
            id: z.string().min(1).max(200),
            document_id: z.string(),
            dataset_id: z.string(),
            content: z.string().max(100000),
            similarity: z.number().finite(),
          }),
        )
        .max(100),
    })
    .optional(),
});

export function normalizeRetrieval(
  payload: unknown,
  manifest: SourceManifest,
  datasetIds: string[],
  now: Date,
  target?: PolicyScope,
): KnowledgeChunk[] {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data)
    throw new AgentError('RETRIEVAL_RESPONSE', '知识检索返回无效结果。');
  const sources = new Map(
    manifest.sources
      .filter((s) => eligible(s, datasetIds, now, target))
      .map((s) => [s.documentId, s]),
  );
  const seen = new Set<string>();
  return parsed.data.data.chunks
    .flatMap((chunk) => {
      const source = sources.get(chunk.document_id);
      if (
        !source ||
        source.datasetId !== chunk.dataset_id ||
        chunk.similarity < 0.2 ||
        !chunk.content.trim() ||
        seen.has(chunk.id)
      )
        return [];
      seen.add(chunk.id);
      return [
        {
          id: chunk.id,
          documentId: chunk.document_id,
          title: source.title,
          url: source.url,
          version: source.version,
          excerpt: chunk.content.slice(0, 2000),
          text: chunk.content.slice(0, 6000),
          score: chunk.similarity,
          ...(source.scope && { scope: source.scope }),
        },
      ];
    })
    .slice(0, 10);
}

const root = fileURLToPath(new URL('../../../../', import.meta.url));
async function readManifest(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ReleasedManifest> {
  checkAbort(signal);
  try {
    if (fromDatabase(env)) return await publishedDocuments(env, signal);
    const sourceText = await readFile(
      resolve(root, env.KNOWLEDGE_SOURCES_PATH ?? 'knowledge/sources.local.json'),
      { encoding: 'utf8', signal },
    );
    if (sourceText.length > 1_000_000) throw new Error('manifest size');
    return sourceManifestSchema.parse(JSON.parse(sourceText));
  } catch {
    checkAbort(signal);
    throw new AgentError('KNOWLEDGE_SOURCES', '知识来源清单尚未配置或格式无效。');
  }
}

// Only the immutable, previously imported guide snapshot has a verified clause
// order. Never infer neighbours from retrieval order, URLs or a schedule.
const snapshotDigest = 'c8ff45bcb04d72c93c27fd651ea7bfc857c5cd5c326e58d994073a3dd86979fa';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const snapshotSchema = z.object({
  documents: z.array(
    z.object({ title: z.string(), url: z.string(), kind: z.string(), chunks: z.array(z.string()) }),
  ),
});
async function guideContext(
  anchor: KnowledgeChunk,
  signal: AbortSignal,
): Promise<KnowledgeChunk[]> {
  if (anchor.version !== '官网核对-2026-12-06' || !anchor.url) return [];
  try {
    const text = await readFile(resolve(root, 'knowledge/guardian-2026-12-06.json'), {
      encoding: 'utf8',
      signal,
    });
    if (text.length > 1_000_000) throw new Error('snapshot size');
    const data: unknown = JSON.parse(text);
    if (digest(data) !== snapshotDigest) throw new Error('snapshot drift');
    const documents = snapshotSchema
      .parse(data)
      .documents.filter(
        (d) => d.kind === 'guide' && d.title === anchor.title && d.url === anchor.url,
      );
    if (documents.length !== 1) return [];
    const { chunks } = documents[0]!;
    const at = chunks.findIndex((c) => c.trim() === anchor.text.trim());
    if (at < 0 || chunks.filter((c) => c.trim() === anchor.text.trim()).length !== 1) return [];
    return [at - 1, at + 1].flatMap((index) => {
      const passage = chunks[index];
      if (!passage || passage.length > 2000) return [];
      return [
        {
          ...anchor,
          id: 'guide-' + digest([anchor.documentId, anchor.version, index, passage]),
          text: passage,
          excerpt: passage,
        },
      ];
    });
  } catch {
    checkAbort(signal);
    throw new AgentError('KNOWLEDGE_SOURCES', '知识原文快照不可用或版本不符。');
  }
}

function ragflowHost(env: NodeJS.ProcessEnv) {
  const base = new URL(env.RAGFLOW_BASE_URL ?? 'http://127.0.0.1:8080');
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new AgentError('AGENT_CONFIG', '知识库配置不完整。');
  return base;
}

const neighboursSchema = z.object({
  code: z.literal(0),
  data: z.object({
    chunks: z
      .array(
        z.object({
          id: z.string(),
          document_id: z.string(),
          dataset_id: z.string(),
          available: z.boolean().optional(),
          content: z.string().max(100000),
        }),
      )
      .max(100),
  }),
});

export function createKnowledgeRetriever(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
): KnowledgeRetriever {
  const configuredIds = (env.RAGFLOW_DATASET_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  function datasets(manifest: ReleasedManifest) {
    return manifest.locations
      ? [...new Set(manifest.sources.map((s) => s.datasetId))]
      : configuredIds;
  }
  async function current(
    sources: readonly AnswerSource[],
    signal: AbortSignal,
    target?: PolicyScope,
  ) {
    const manifest = await readManifest(env, signal);
    const datasetIds = datasets(manifest);
    const now = new Date();
    return sources.every((item) =>
      manifest.sources.some(
        (source) => matchesRelease(item, source) && eligible(source, datasetIds, now, target),
      ),
    );
  }
  return {
    current,
    async context(anchor, signal, target) {
      if (!appliesTo(anchor.scope, target)) return [];
      const manifest = await readManifest(env, signal);
      const source = manifest.sources.find(
        (s) => matchesRelease(anchor, s) && eligible(s, datasets(manifest), new Date(), target),
      );
      if (!source) return [];
      if (!manifest.locations || source.version === '官网核对-2026-12-06')
        return guideContext(anchor, signal);
      // RAGFlow relevance order is not document order. Use the publication's
      // approved locations, rechecking each adjacent block against its digest.
      const order = manifest.locations.get(source.documentId);
      const at =
        order?.findIndex((l) => l.chunkId === anchor.id && l.hash === digest(anchor.text.trim())) ??
        -1;
      if (!order || at < 0 || order.length === 1) return [];
      if (
        !env.RAGFLOW_API_KEY ||
        ![source.datasetId, source.documentId].every((s) => /^[a-z0-9_-]{1,100}$/iu.test(s))
      )
        throw new AgentError('KNOWLEDGE_SOURCES', '无法核对相邻条款。');
      const endpoint = new URL(
        '/api/v1/datasets/' +
          source.datasetId +
          '/documents/' +
          source.documentId +
          '/chunks?page_size=100',
        ragflowHost(env),
      );
      const response = await fetcher(endpoint, {
        headers: { Authorization: 'Bearer ' + env.RAGFLOW_API_KEY },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (!response.ok)
        throw new AgentError('RETRIEVAL_UNAVAILABLE', '暂时无法核对相邻条款。', true);
      const result = neighboursSchema.safeParse(await response.json());
      if (!result.success) throw new AgentError('RETRIEVAL_RESPONSE', '相邻条款返回无效。');
      const nearby: KnowledgeChunk[] = [];
      for (const location of [order[at - 1], order[at + 1]]) {
        if (!location) continue;
        const chunk = result.data.data.chunks.find((c) => c.id === location.chunkId);
        if (
          !chunk ||
          chunk.dataset_id !== source.datasetId ||
          chunk.document_id !== source.documentId ||
          chunk.available === false ||
          digest(chunk.content.trim()) !== location.hash
        )
          throw new AgentError('RETRIEVAL_RESPONSE', '相邻条款与已发布版本不符。');
        nearby.push({ ...anchor, id: chunk.id, text: chunk.content, excerpt: chunk.content });
      }
      return (await current([anchor], signal, target)) ? nearby : [];
    },
    async retrieve(question, signal, target) {
      if (
        !env.RAGFLOW_API_KEY ||
        (!fromDatabase(env) && (!configuredIds.length || configuredIds.length > 20))
      )
        throw new AgentError('KNOWLEDGE_NOT_CONFIGURED', '知识库尚未配置完成。');
      const base = ragflowHost(env);
      const manifest = await readManifest(env, signal);
      const datasetIds = datasets(manifest);
      const now = new Date();
      const allowed = manifest.sources.filter((s) => eligible(s, datasetIds, now, target));
      // An empty filter may expand to the whole dataset. Fail closed instead.
      if (!allowed.length) return [];
      const startedAt = Date.now();
      const chunks = await bounded(
        signal,
        integerSetting(env, 'TOOL_TIMEOUT_MS', 15000, 60000),
        async (requestSignal) => {
          const found: KnowledgeChunk[] = [];
          const selectedIds = [...new Set(allowed.map((s) => s.datasetId))];
          for (let i = 0; i < selectedIds.length; i += 20) {
            const batchIds = selectedIds.slice(i, i + 20);
            const batch = allowed.filter((s) => batchIds.includes(s.datasetId));
            let response: Response;
            try {
              response = await fetcher(new URL('/api/v1/retrieval', base), {
                method: 'POST',
                redirect: 'error',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${env.RAGFLOW_API_KEY}`,
                },
                body: JSON.stringify({
                  question,
                  dataset_ids: batchIds,
                  document_ids: batch.map((s) => s.documentId),
                  page: 1,
                  page_size: 10,
                  similarity_threshold: 0.2,
                  keywords_similarity_weight: 0.7,
                  highlight: false,
                  include_knowledge_compilation: false,
                }),
                signal: requestSignal,
              });
            } catch {
              throw new AgentError('RETRIEVAL_UNAVAILABLE', '知识检索暂不可用。', true);
            }
            if (!response.ok)
              throw new AgentError(
                'RETRIEVAL_UNAVAILABLE',
                '知识检索暂不可用。',
                [408, 500, 502, 503, 504].includes(response.status),
              );
            const text = await response.text();
            if (text.length > 2_000_000)
              throw new AgentError('RETRIEVAL_RESPONSE', '知识检索返回无效结果。');
            let payload: unknown;
            try {
              payload = JSON.parse(text);
            } catch {
              throw new AgentError('RETRIEVAL_RESPONSE', '知识检索返回无效结果。');
            }
            const normalized = normalizeRetrieval(
              payload,
              { sources: batch },
              batchIds,
              new Date(),
              target,
            );
            for (const item of normalized) {
              if (
                manifest.locations &&
                !manifest.locations
                  .get(item.documentId)
                  ?.some((l) => l.chunkId === item.id && l.hash === digest(item.text.trim()))
              )
                throw new AgentError('RETRIEVAL_RESPONSE', '索引内容与已发布版本不符。');
              found.push(item);
            }
          }
          return selectedIds.length > 20
            ? found.sort((a, b) => b.score - a.score).slice(0, 10)
            : found;
        },
      );
      await recordOperation('retriever', 'ragflow.retrieval', startedAt, {
        metadata: { datasets: datasetIds.length, chunks: chunks.length },
      });
      if (manifest.locations && chunks.length && !(await current(chunks, signal, target)))
        throw new AgentError('KNOWLEDGE_SOURCES', '知识版本发生变化，请重新查询。', true);
      return chunks;
    },
  };
}
