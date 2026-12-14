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
  type PolicyAudience,
} from '@gard/contracts';
import type { RuntimeOptions } from '../agent/ports.js';
import { meteredTool } from '../agent/online-runtime.js';
export { sourceManifestSchema, type SourceManifest } from '@gard/contracts';
export type KnowledgeChunk = AnswerSource & {
  text: string;
  score: number;
  chapter?: string | undefined;
  scope?: KnowledgeScope | undefined;
};
export type PolicyScope = Extract<KnowledgeScope, { kind: 'session' }>;
export type PolicyRestrictions = PolicyAudience & {
  // Only the validated dependency projection may supply lot IDs.
  lotIds?: readonly string[];
};
type ReadContext = (
  anchor: KnowledgeChunk,
  signal: AbortSignal,
  scope?: PolicyScope,
  restrictions?: PolicyRestrictions,
) => Promise<KnowledgeChunk[]>;
export interface KnowledgeRetriever {
  retrieve(
    question: string,
    signal: AbortSignal,
    scope?: PolicyScope,
    restrictions?: PolicyRestrictions,
    runtime?: RuntimeOptions,
  ): Promise<KnowledgeChunk[]>;
  context?: ReadContext;
  chapter?: ReadContext;
  current?(
    sources: readonly AnswerSource[],
    signal: AbortSignal,
    scope?: PolicyScope,
    restrictions?: PolicyRestrictions,
  ): Promise<boolean>;
}

export function appliesTo(
  scope: KnowledgeScope | undefined,
  target?: PolicyScope,
  restrictions?: PolicyRestrictions,
) {
  if (!scope || scope.kind === 'unknown') return !target;
  if (scope.role && scope.role !== (restrictions?.role ?? target?.role)) return false;
  if (scope.channel && scope.channel !== (restrictions?.channel ?? target?.channel)) return false;
  if (!target) return scope.kind === 'general';
  if (
    scope.kind !== 'session' ||
    scope.eventId !== target.eventId ||
    scope.sessionId !== target.sessionId
  )
    return false;
  if (!scope.lotId) return true;
  if (target.lotId && scope.lotId !== target.lotId) return false;
  return restrictions?.lotIds?.includes(scope.lotId) ?? Boolean(target.lotId);
}

function eligible(
  source: SourceManifest['sources'][number],
  datasets: string[],
  now: Date,
  target?: PolicyScope,
  restrictions?: PolicyRestrictions,
) {
  return (
    source.approved &&
    datasets.includes(source.datasetId) &&
    new Date(source.effectiveAt) <= now &&
    new Date(source.expiresAt) > now &&
    appliesTo(source.scope, target, restrictions)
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
  restrictions?: PolicyRestrictions,
): KnowledgeChunk[] {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data)
    throw new AgentError('RETRIEVAL_RESPONSE', '知识检索返回无效结果。');
  const sources = new Map(
    manifest.sources
      .filter((s) => eligible(s, datasetIds, now, target, restrictions))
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
    restrictions?: PolicyRestrictions,
  ) {
    const manifest = await readManifest(env, signal);
    const datasetIds = datasets(manifest);
    const now = new Date();
    return sources.every((item) =>
      manifest.sources.some(
        (source) =>
          matchesRelease(item, source) && eligible(source, datasetIds, now, target, restrictions),
      ),
    );
  }
  function readContext(wholeChapter: boolean): ReadContext {
    return async (anchor, signal, target, restrictions) => {
      if (!appliesTo(anchor.scope, target, restrictions)) return [];
      const manifest = await readManifest(env, signal);
      const source = manifest.sources.find(
        (s) =>
          matchesRelease(anchor, s) &&
          eligible(s, datasets(manifest), new Date(), target, restrictions),
      );
      if (!source) return [];
      if (!manifest.locations || source.version === '官网核对-2026-12-06')
        return wholeChapter ? [] : guideContext(anchor, signal);
      // Only approved locations determine order and chapter boundaries.
      const order = manifest.locations.get(source.documentId);
      const at =
        order?.findIndex((l) => l.chunkId === anchor.id && l.hash === digest(anchor.text.trim())) ??
        -1;
      if (!order || at < 0) return [];
      const chapter = order[at]!.chapter;
      if (wholeChapter && (!chapter || chapter !== anchor.chapter)) return [];
      const locations = wholeChapter
        ? order.filter((entry) => entry.chapter === chapter)
        : order.filter((entry, i) => Math.abs(at - i) === 1 && entry.chapter === chapter);
      // Never silently truncate an exception from a chapter.
      if (!locations.length || locations.length > 10) return [];
      if (
        !env.RAGFLOW_API_KEY ||
        ![source.datasetId, source.documentId].every((s) => /^[a-z0-9_-]{1,100}$/iu.test(s))
      )
        throw new AgentError('KNOWLEDGE_SOURCES', '无法核对条款。');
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
      if (!response.ok) throw new AgentError('RETRIEVAL_UNAVAILABLE', '暂时无法核对条款。', true);
      const result = neighboursSchema.safeParse(await response.json());
      if (!result.success) throw new AgentError('RETRIEVAL_RESPONSE', '条款返回无效。');
      const nearby: KnowledgeChunk[] = [];
      let remaining = 6000;
      for (const location of locations) {
        const matches = result.data.data.chunks.filter((c) => c.id === location.chunkId);
        const chunk = matches[0];
        if (
          !chunk ||
          matches.length !== 1 ||
          chunk.dataset_id !== source.datasetId ||
          chunk.document_id !== source.documentId ||
          chunk.available === false ||
          digest(chunk.content.trim()) !== location.hash
        )
          throw new AgentError('RETRIEVAL_RESPONSE', '条款与已发布版本不符。');
        if (chunk.content.length > 2000 || (remaining -= chunk.content.length) < 0) return [];
        nearby.push({ ...anchor, id: chunk.id, text: chunk.content, excerpt: chunk.content });
      }
      return (await current([anchor], signal, target, restrictions)) ? nearby : [];
    };
  }
  return {
    current,
    context: readContext(false),
    chapter: readContext(true),
    async retrieve(question, signal, target, restrictions, runtime) {
      if (
        !env.RAGFLOW_API_KEY ||
        (!fromDatabase(env) && (!configuredIds.length || configuredIds.length > 20))
      )
        throw new AgentError('KNOWLEDGE_NOT_CONFIGURED', '知识库尚未配置完成。');
      const base = ragflowHost(env);
      const manifest = await readManifest(env, signal);
      const datasetIds = datasets(manifest);
      const now = new Date();
      const allowed = manifest.sources.filter((s) =>
        eligible(s, datasetIds, now, target, restrictions),
      );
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
              const send = (active: AbortSignal) =>
                fetcher(new URL('/api/v1/retrieval', base), {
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
                  signal: active,
                });
              response =
                i === 0
                  ? await send(requestSignal)
                  : await meteredTool(runtime, 'retrieval_batch', requestSignal, send);
            } catch (error) {
              if (error instanceof AgentError) throw error;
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
              restrictions,
            );
            for (const item of normalized) {
              const location = manifest.locations
                ?.get(item.documentId)
                ?.find((l) => l.chunkId === item.id && l.hash === digest(item.text.trim()));
              if (manifest.locations && !location)
                throw new AgentError('RETRIEVAL_RESPONSE', '索引内容与已发布版本不符。');
              // A sole approved block is already the whole chapter. A
              // multi-block chapter must be checked before using any amount.
              const multipart =
                location?.chapter &&
                manifest.locations
                  ?.get(item.documentId)
                  ?.some((l) => l.chunkId !== location.chunkId && l.chapter === location.chapter);
              found.push({ ...item, ...(multipart && { chapter: location.chapter }) });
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
      if (
        manifest.locations &&
        chunks.length &&
        !(await current(chunks, signal, target, restrictions))
      )
        throw new AgentError('KNOWLEDGE_SOURCES', '知识版本发生变化，请重新查询。', true);
      return chunks;
    },
  };
}
