import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  lotDocumentId,
  lotFingerprint,
  lotDocumentSchema,
  lotRowSchema,
  lotStagingIndex,
  lotVectorSchema,
  type LotDocument,
  type LotEmbedding,
  type LotExtraction,
  type LotReference,
} from '@gard/contracts';
import { z } from 'zod';

const terms = { type: 'keyword' } as const;

// The writer has no operation for alias changes, release or deletion.
export function lotCandidateMapping(dimensions: number) {
  return {
    index: lotStagingIndex,
    mappings: {
      dynamic: 'strict',
      properties: {
        eventId: terms,
        sessionId: terms,
        lotId: terms,
        itemCode: { type: 'long' },
        title: { type: 'text', fields: { exact: terms } },
        artistName: terms,
        creationYear: { type: 'integer' },
        sourceUrl: { type: 'keyword', index: false },
        passages: { type: 'object', enabled: false },
        extraction: { type: 'object', enabled: false },
        catalogueText: { type: 'text' },
        contentHash: terms,
        recordVersion: terms,
        embeddingModel: terms,
        embeddingKey: terms,
        vector: {
          type: 'dense_vector',
          dims: z.int().min(2).max(2048).parse(dimensions),
          index: false,
        },
      },
    },
  };
}

export interface LotCandidateStore {
  get(index: typeof lotStagingIndex, id: string, signal: AbortSignal): Promise<LotDocument | null>;
  put(
    index: typeof lotStagingIndex,
    id: string,
    doc: LotDocument,
    signal: AbortSignal,
  ): Promise<void>;
  cachedVector?(
    index: typeof lotStagingIndex,
    key: string,
    signal: AbortSignal,
  ): Promise<number[] | null>;
}

export type LotReport =
  | {
      row: number;
      status: 'staged' | 'unchanged' | 'duplicate';
      ref: LotReference;
    }
  | {
      row: number;
      status: 'invalid' | 'failed';
      reason: 'shape' | 'association' | 'conflict' | 'embedding' | 'storage';
    };

function sha256(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function checkLotBatch(
  rows: readonly unknown[],
  sessions: ReadonlyMap<string, string>,
  embedding?: Pick<LotEmbedding, 'model' | 'dimensions'>,
  extractions?: ReadonlyMap<string, LotExtraction>,
) {
  if (rows.length > 1000) throw new Error('Split lots into smaller batches');
  if (embedding) {
    z.int().min(2).max(2048).parse(embedding.dimensions);
    if (z.string().trim().min(1).max(300).parse(embedding.model) !== embedding.model)
      throw new Error('Invalid embedding model identifier');
  }
  const versions = new Map<string, Set<string>>();
  // Check the entire batch before writing. Neither of two conflicting records wins.
  const batch = rows.map((raw, i) => {
    const row = i + 1;
    const parsed = lotRowSchema.safeParse(raw);
    if (!parsed.success) return { row, reason: 'shape' } as const;
    const extraction = extractions?.get(parsed.data.lotId);
    const data = extraction ? { ...parsed.data, extraction } : parsed.data;
    if (sessions.get(data.sessionId) !== data.eventId)
      return { row, reason: 'association' } as const;
    const keys = [data.lotId, data.sessionId + '#' + data.itemCode];
    const prepared = lotFingerprint(data, embedding, sha256);
    const ref = { lotId: data.lotId, recordVersion: prepared.recordVersion };
    for (const key of keys) {
      const group = versions.get(key) ?? new Set<string>();
      group.add(ref.recordVersion);
      versions.set(key, group);
    }
    return { row, data, keys, ref, ...prepared };
  });
  return batch.map((entry) => {
    if ('reason' in entry) return entry;
    if (entry.keys.some((key) => versions.get(key)!.size > 1))
      return { row: entry.row, reason: 'conflict' } as const;
    return entry;
  });
}

export async function stageLots(
  rows: readonly unknown[],
  sessions: ReadonlyMap<string, string>,
  store: LotCandidateStore,
  signal: AbortSignal,
  embedding?: LotEmbedding,
  extractions?: ReadonlyMap<string, LotExtraction>,
): Promise<LotReport[]> {
  signal.throwIfAborted();
  const batch = checkLotBatch(rows, sessions, embedding, extractions);
  const report: LotReport[] = [];
  const seen = new Set<string>();
  const vectors = new Map<string, number[]>();
  for (const entry of batch) {
    signal.throwIfAborted();
    const { row } = entry;
    if ('reason' in entry) {
      report.push({ row, status: 'invalid', reason: entry.reason });
      continue;
    }
    const { data, ref, contentHash, catalogueText, artwork, embeddingKey } = entry;
    const id = lotDocumentId(ref);
    if (seen.has(id)) {
      report.push({ row, status: 'duplicate', ref });
      continue;
    }
    const fields = {
      ...data,
      contentHash,
      catalogueText,
      recordVersion: ref.recordVersion,
      embeddingKey,
      embeddingModel: embedding?.model ?? null,
    };
    let stage: 'storage' | 'embedding' = 'storage';
    try {
      const old = await store.get(lotStagingIndex, id, signal);
      signal.throwIfAborted();
      if (old) {
        const stored = lotDocumentSchema.parse(old);
        if (
          !isDeepStrictEqual(stored, { ...fields, vector: stored.vector }) ||
          stored.vector?.length !== embedding?.dimensions
        )
          throw new Error('Candidate version mismatch');
        report.push({ row, status: 'unchanged', ref });
      } else {
        let vector: number[] | null = null;
        if (embedding && embeddingKey) {
          const cached =
            vectors.get(embeddingKey) ??
            (await store.cachedVector?.(lotStagingIndex, embeddingKey, signal));
          signal.throwIfAborted();
          stage = 'embedding';
          vector = lotVectorSchema.parse(cached ?? (await embedding.embed(artwork, signal)));
          if (vector.length !== embedding.dimensions)
            throw new Error('Invalid embedding dimensions');
          vectors.set(embeddingKey, vector);
        }
        stage = 'storage';
        const doc = lotDocumentSchema.parse({ ...fields, vector });
        signal.throwIfAborted();
        await store.put(lotStagingIndex, id, doc, signal);
        signal.throwIfAborted();
        report.push({ row, status: 'staged', ref });
      }
      seen.add(id);
    } catch {
      signal.throwIfAborted();
      report.push({ row, status: 'failed', reason: stage });
    }
  }
  return report;
}
