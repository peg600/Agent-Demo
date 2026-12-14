import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RuntimeOptions } from '../agent/ports.js';
import { meteredTool } from '../agent/online-runtime.js';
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
    body: { query: unknown; size: number; _source?: false; sort?: typeof stableOrder },
    signal: AbortSignal,
  ): Promise<unknown>;
}

function allowed(doc: LotDocument, q: LotQuery, visible: ReadonlyMap<string, string>) {
  return (
    visible.get(doc.lotId) === doc.recordVersion &&
    !q.exclude.includes(doc.lotId) &&
    !q.excludeItemCodes?.includes(doc.itemCode) &&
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
    must_not: [
      ...(q.exclude.length ? [{ terms: { lotId: q.exclude } }] : []),
      ...(q.excludeItemCodes?.length ? [{ terms: { itemCode: q.excludeItemCodes } }] : []),
    ],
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
function fuse(channels: string[][]) {
  const scores = new Map<string, number>();
  for (const channel of channels) {
    [...new Set(channel)].forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i)));
  }
  return [...scores].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

function hintScore(doc: LotDocument, semanticText?: string) {
  if (!semanticText || !doc.extraction) return 0;
  const text = semanticText.normalize('NFKC').toLowerCase();
  // Inferred tags may break close ties within the same fixed result window.
  // No tag can add an item to the allowlist or become catalogue evidence.
  return doc.extraction.features.some(
    (f) =>
      f.basis === 'inference' &&
      (f.kind === 'theme' || f.kind === 'style') &&
      text.includes(f.value.normalize('NFKC').toLowerCase()),
  )
    ? 0.001
    : 0;
}

const idResponseSchema = responseSchema.extend({
  hits: z.object({ hits: z.array(z.object({ _id: z.string().min(1) })).max(5000) }),
});
const stableOrder = ['_score', { lotId: 'asc' }];
const windowSize = 40;
type QueryContext = {
  onCount?: (total: number) => void;
  runtime?: RuntimeOptions;
};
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
    const payload = await source.search(lotReadAlias, { query, size, sort: stableOrder }, signal);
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
    context?: QueryContext,
  ) {
    if (sessionIds && !sessionIds.length) return [];
    const before = await active(signal);
    if (seed && before.get(seed.lotId) !== seed.recordVersion) return [];
    const refs = [...before].map(([lotId, recordVersion]) => ({ lotId, recordVersion }));
    if (!refs.length) return [];
    const base = filters(q, refs, sessionIds);
    const probes: unknown[] = [];
    let vectorModel: string | undefined;
    let dimensions: number | undefined;
    if (q.semanticText || seed) {
      if (!seed && !embedding) throw new Error('Lot embeddings unavailable');
      const model = seed ? seed.embeddingModel : embedding!.model;
      const vector = seed
        ? seed.vector
        : lotVectorSchema.parse(
            context?.runtime
              ? await meteredTool(context.runtime, 'embedding', signal, (active) =>
                  embedding!.embed(q.semanticText!, active),
                )
              : await embedding!.embed(q.semanticText!, signal),
          );
      if (!model || !vector || (!seed && vector.length !== embedding!.dimensions))
        throw new Error('Missing or incompatible lot embedding');
      vectorModel = model;
      dimensions = vector.length;
      probes.push(vectorQuery(base, model, vector));
    }
    const terms = seed ? q.similarityText : q.semanticText;
    if (!seed || terms) {
      const must = terms
        ? [...base.must, { multi_match: { query: terms, fields: ['title^3', 'catalogueText'] } }]
        : base.must;
      probes.push({ bool: { ...base, must } });
    }

    // Retrieve a stable global order using IDs only for larger catalogues.
    // Hydrate just the fixed 40-row windows intersecting this page. Their
    // boundaries do not depend on a user's chosen page size.
    const byId = new Map(refs.map((r) => [lotDocumentId(r), r]));
    const loaded = new Map<string, LotDocument>();
    const matches = (doc: LotDocument) =>
      (!sessionIds || sessionIds.includes(doc.sessionId)) && allowed(doc, q, before);
    // The enclosing tool reserves its first ES call. For similarity that
    // reservation was already used by the version-checked seed read.
    const extraSearch = <T>(fn: (s: AbortSignal) => Promise<T>) =>
      context?.runtime ? meteredTool(context.runtime, 'lot_search', signal, fn) : fn(signal);
    const channels = await Promise.all(
      probes.map((probe, i) => {
        const fetchRank = async (active: AbortSignal) => {
          if (refs.length <= windowSize) {
            const docs = await fetchChannel(probe, windowSize, active);
            return docs
              .filter(
                (doc) =>
                  matches(doc) &&
                  (i !== 0 ||
                    !vectorModel ||
                    (doc.embeddingModel === vectorModel && doc.vector?.length === dimensions)),
              )
              .map((doc) => {
                const id = lotDocumentId(doc);
                loaded.set(id, doc);
                return id;
              });
          }
          active.throwIfAborted();
          const raw = await source.search(
            lotReadAlias,
            { query: probe, size: refs.length, _source: false, sort: stableOrder },
            active,
          );
          active.throwIfAborted();
          const hits = idResponseSchema.parse(raw).hits.hits;
          if (hits.some((hit) => !byId.has(hit._id))) throw Error('Unexpected catalogue result');
          return hits.map((hit) => hit._id);
        };
        return seed || i > 0 ? extraSearch(fetchRank) : fetchRank(signal);
      }),
    );
    const ranked = fuse(channels);
    const start = q.offset ?? 0;
    const end = Math.min(start + q.limit, ranked.length);
    const windows: LotDocument[] = [];
    const first = Math.floor(start / windowSize) * windowSize;
    for (let at = first; at < end; at += windowSize) {
      const batch = ranked.slice(at, at + windowSize);
      if (refs.length > windowSize) {
        const ids = batch.map(([id]) => id);
        const docs = await extraSearch((s) =>
          fetchChannel({ ids: { values: ids } }, ids.length, s),
        );
        for (const doc of docs) {
          if (!matches(doc) || !ids.includes(lotDocumentId(doc)))
            throw Error('Catalogue filter mismatch');
          loaded.set(lotDocumentId(doc), doc);
        }
      }
      const rows = batch.map(([id, score]) => {
        const doc = loaded.get(id);
        if (!doc) throw Error('Active lot version is unavailable');
        return { doc, score: score + hintScore(doc, q.semanticText) };
      });
      rows.sort((a, b) => b.score - a.score);
      windows.push(...rows.map(({ doc }) => doc));
    }
    const after = await active(signal);
    if (seed && after.get(seed.lotId) !== seed.recordVersion) return [];
    const visible = windows.filter((doc) => allowed(doc, q, after));
    context?.onCount?.(
      ranked.filter(([id]) => {
        const ref = byId.get(id);
        return ref && after.get(ref.lotId) === ref.recordVersion;
      }).length,
    );
    return visible.slice(start - first, start - first + q.limit).map(summary);
  }
  return {
    search(
      value: unknown,
      signal: AbortSignal,
      sessionIds?: readonly string[],
      context?: QueryContext,
    ) {
      const q = lotQuerySchema.parse(value);
      if (q.similarityText) throw Error('Similarity needs a reference');
      return query(q, signal, undefined, sessionIds, context);
    },
    async locate(value: unknown, signal: AbortSignal) {
      const q = lotQuerySchema.parse(value);
      if (!q.title && !q.itemCode) throw new Error('Specify a title or item code');
      if (q.semanticText || q.similarityText || q.offset)
        throw new Error('Semantic ranking cannot determine lot identity');
      const matches = await query({ ...q, limit: Math.max(q.limit, 2) }, signal);
      if (matches.length === 1) return { outcome: 'selected', lot: matches[0]! } as const;
      return { outcome: matches.length ? 'ambiguous' : 'no_match', matches } as const;
    },
    async detail(value: unknown, signal: AbortSignal) {
      const doc = await read(value, signal);
      if (!doc) return null;
      const facts: LotDocument['passages'] = [];
      for (const field of doc.extraction?.features ?? []) {
        if (facts.length >= Math.min(10, 256 - doc.passages.length)) break;
        if (field.basis !== 'fact' || field.kind === 'theme' || field.kind === 'style') continue;
        const kind = field.kind === 'quantity' ? 'depiction' : field.kind;
        if ([...doc.passages, ...facts].some((p) => p.kind === kind && p.quote === field.quote))
          continue;
        // The contract checks passage offsets and quotes against the catalogue.
        // Return exact supporting text only. Never expose the model label.
        facts.push({ kind, quote: field.quote });
      }
      return { ...summary(doc), passages: [...facts, ...doc.passages] };
    },
    async similar(
      ref: unknown,
      value: unknown,
      signal: AbortSignal,
      sessionIds?: readonly string[],
      context?: QueryContext,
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
        context,
      );
    },
  };
}
