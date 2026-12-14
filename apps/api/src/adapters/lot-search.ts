import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  lotDocumentId,
  lotFingerprint,
  lotDocumentSchema,
  lotQuerySchema,
  lotReadAlias,
  lotRefSchema,
  lotVectorSchema,
  type LotDocument,
  type LotEmbedding,
  type LotQuery,
  type LotReference,
} from '@gard/contracts';

const detailSchema = lotRefSchema.partial({ recordVersion: true });
const responseSchema = z.object({
  timed_out: z.literal(false),
  _shards: z.object({ failed: z.literal(0) }),
  hits: z.object({
    hits: z.array(z.object({ _id: z.string(), _source: lotDocumentSchema })).max(40),
  }),
});
const exactFields = [
  'eventId',
  'sessionId',
  'itemCode',
  'artistName',
  'title',
  'creationYear',
] as const;

export interface LotReadSource {
  // Supplied by the release authority. A missing, failed or empty snapshot never
  // grants access to every record in the index. This adapter is for small inventories.
  active(signal: AbortSignal): Promise<readonly LotReference[]>;
  search(
    alias: typeof lotReadAlias,
    body: { query: unknown; size: number },
    signal: AbortSignal,
  ): Promise<unknown>;
}

function allowed(doc: LotDocument, q: LotQuery, visible: ReadonlyMap<string, string>) {
  return (
    visible.get(doc.lotId) === doc.recordVersion &&
    !q.exclude.includes(doc.lotId) &&
    exactFields.every((key) => q[key] === undefined || q[key] === doc[key])
  );
}

function filters(q: LotQuery, refs: LotReference[], sessionIds?: readonly string[]) {
  return {
    filter: [
      { ids: { values: refs.map(lotDocumentId) } },
      ...(sessionIds ? [{ terms: { sessionId: sessionIds } }] : []),
      ...exactFields
        .filter((k) => q[k] !== undefined)
        .map((key) => ({ term: { [key === 'title' ? 'title.exact' : key]: q[key] } })),
    ],
    must_not: q.exclude.length ? [{ terms: { lotId: q.exclude } }] : [],
    must: q.text
      ? [{ multi_match: { query: q.text, fields: ['title^3', 'catalogueText'], operator: 'and' } }]
      : [],
  };
}

function vectorQuery(base: ReturnType<typeof filters>, model: string, vector: number[]) {
  return {
    script_score: {
      query: {
        bool: {
          ...base,
          filter: [
            ...base.filter,
            { term: { embeddingModel: model } },
            { exists: { field: 'vector' } },
          ],
        },
      },
      script: { source: "cosineSimilarity(params.v, 'vector') + 1.0", params: { v: vector } },
    },
  };
}

// Reciprocal rank fusion uses the order of each channel, not incomparable raw scores.
function fuse(channels: LotDocument[][]) {
  const ranked = new Map<string, { doc: LotDocument; score: number }>();
  for (const channel of channels) {
    const seen = new Set<string>();
    channel.forEach((doc, i) => {
      if (seen.has(doc.lotId)) return;
      seen.add(doc.lotId);
      const entry = ranked.get(doc.lotId) ?? { doc, score: 0 };
      entry.score += 1 / (61 + i);
      ranked.set(doc.lotId, entry);
    });
  }
  return [...ranked.values()]
    .sort((a, b) => b.score - a.score || a.doc.lotId.localeCompare(b.doc.lotId))
    .map((entry) => entry.doc);
}

function summary(doc: LotDocument) {
  const {
    eventId,
    sessionId,
    lotId,
    itemCode,
    recordVersion,
    title,
    artistName,
    creationYear,
    sourceUrl,
  } = doc;
  return {
    eventId,
    sessionId,
    lotId,
    itemCode,
    recordVersion,
    title,
    artistName,
    creationYear,
    sourceUrl,
  };
}

export type LotSearch = ReturnType<typeof createLotSearch>;

export function createLotSearch(source: LotReadSource, embedding?: LotEmbedding) {
  async function active(signal: AbortSignal) {
    signal.throwIfAborted();
    const snapshot = z
      .array(lotRefSchema)
      .max(5000)
      .parse(await source.active(signal));
    signal.throwIfAborted();
    const visible = new Map(snapshot.map((ref) => [ref.lotId, ref.recordVersion]));
    if (visible.size !== snapshot.length) throw new Error('Ambiguous active lot versions');
    return visible;
  }

  async function fetchChannel(query: unknown, size: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const payload = await source.search(lotReadAlias, { query, size }, signal);
    signal.throwIfAborted();
    return responseSchema.parse(payload).hits.hits.map(({ _id, _source }) => {
      const model =
        _source.embeddingModel && _source.vector
          ? { model: _source.embeddingModel, dimensions: _source.vector.length }
          : undefined;
      const expected = lotFingerprint(_source, model, (text) =>
        createHash('sha256').update(text).digest('hex'),
      );
      if (
        _id !== lotDocumentId(_source) ||
        expected.recordVersion !== _source.recordVersion ||
        expected.contentHash !== _source.contentHash ||
        expected.catalogueText !== _source.catalogueText ||
        expected.embeddingKey !== _source.embeddingKey
      )
        throw new Error('Lot index identity mismatch');
      return _source;
    });
  }

  async function read(value: unknown, signal: AbortSignal) {
    const { lotId, recordVersion } = detailSchema.parse(value);
    const current = (await active(signal)).get(lotId);
    if (!current || (recordVersion && current !== recordVersion)) return null;
    const id = lotDocumentId({ lotId, recordVersion: current });
    const found = await fetchChannel({ ids: { values: [id] } }, 1, signal);
    if ((await active(signal)).get(lotId) !== current) return null;
    if (!found.length) throw new Error('Active lot version is unavailable');
    if (found.length !== 1 || lotDocumentId(found[0]!) !== id)
      throw new Error('Lot detail identity mismatch');
    return found[0]!;
  }

  async function query(
    q: LotQuery,
    signal: AbortSignal,
    seed?: LotDocument,
    sessionIds?: readonly string[],
  ) {
    if (sessionIds && !sessionIds.length) return [];
    const before = await active(signal);
    if (seed && before.get(seed.lotId) !== seed.recordVersion) return [];
    const refs = [...before].map(([lotId, recordVersion]) => ({ lotId, recordVersion }));
    if (!refs.length) return [];
    const base = filters(q, refs, sessionIds);
    const size = Math.min(q.limit * 2, 40);
    const channels: Promise<LotDocument[]>[] = [];
    if (q.semanticText || seed) {
      if (!seed && !embedding) throw new Error('Lot embeddings unavailable');
      const model = seed ? seed.embeddingModel : embedding!.model;
      const vector = seed
        ? seed.vector
        : lotVectorSchema.parse(await embedding!.embed(q.semanticText!, signal));
      if (!model || !vector || (!seed && vector.length !== embedding!.dimensions))
        throw new Error('Missing or incompatible lot embedding');
      channels.push(
        fetchChannel(vectorQuery(base, model, vector), size, signal).then((rows) =>
          rows.filter(
            (row) => row.embeddingModel === model && row.vector?.length === vector.length,
          ),
        ),
      );
    }
    if (!seed) {
      const must = q.semanticText
        ? [
            ...base.must,
            { multi_match: { query: q.semanticText, fields: ['title^3', 'catalogueText'] } },
          ]
        : base.must;
      channels.push(fetchChannel({ bool: { ...base, must } }, size, signal));
    }
    const results = await Promise.all(channels);
    const after = await active(signal);
    if (seed && after.get(seed.lotId) !== seed.recordVersion) return [];
    const rows = fuse(
      results.map((channel) =>
        channel.filter(
          (doc) =>
            (!sessionIds || sessionIds.includes(doc.sessionId)) &&
            allowed(doc, q, before) &&
            allowed(doc, q, after),
        ),
      ),
    );
    return rows.slice(0, q.limit).map(summary);
  }
  return {
    search(value: unknown, signal: AbortSignal, sessionIds?: readonly string[]) {
      return query(lotQuerySchema.parse(value), signal, undefined, sessionIds);
    },
    async locate(value: unknown, signal: AbortSignal) {
      const q = lotQuerySchema.parse(value);
      if (!q.title && !q.itemCode) throw new Error('Specify a title or item code');
      if (q.semanticText) throw new Error('Semantic ranking cannot determine lot identity');
      const matches = await query({ ...q, limit: Math.max(q.limit, 2) }, signal);
      if (matches.length === 1) return { outcome: 'selected', lot: matches[0]! } as const;
      return { outcome: matches.length ? 'ambiguous' : 'no_match', matches } as const;
    },
    async detail(value: unknown, signal: AbortSignal) {
      const doc = await read(value, signal);
      return doc ? { ...summary(doc), passages: doc.passages } : null;
    },
    async similar(
      ref: unknown,
      value: unknown,
      signal: AbortSignal,
      sessionIds?: readonly string[],
    ) {
      const q = lotQuerySchema.parse(value);
      if (q.semanticText) throw new Error('Choose one similarity reference');
      const seed = await read(ref, signal);
      if (!seed) return [];
      return query(
        { ...q, exclude: [...new Set([...q.exclude, seed.lotId])] },
        signal,
        seed,
        sessionIds,
      );
    },
  };
}
