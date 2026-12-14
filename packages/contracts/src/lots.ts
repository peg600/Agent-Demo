import { z } from 'zod';

// Only trusted hosts choose the index and the set of readable versions.
export const lotStagingIndex = 'auction_lots_stage_v1';
export const lotReadAlias = 'auction_lots_read';
export const lotIdSchema = z.string().regex(/^[1-9]\d{0,29}$/);
const eventId = z.string().regex(/^gd-\d{4}-[a-z]{2}\d{3}$/);
const sessionId = z.string().regex(/^gd-\d{4}-[a-z]{2}\d{3}-\d{3}-\d{3}$/);
const itemCode = z.int().positive();
const creationYear = z.int().min(1).max(9999);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().trim().min(1).max(300);
const text = z.string().trim().min(1).max(500);

export const lotPassageSchema = z.strictObject({
  kind: z.enum([
    'description',
    'inscription',
    'seal',
    'dedicatee',
    'provenance',
    'depiction',
    'negation',
    'age',
  ]),
  // One exact quote per entry. Array positions refer to the supplied text, not page numbers.
  quote: z.string().min(1).max(12000).regex(/\S/u),
});
export const lotRowSchema = z
  .strictObject({
    eventId,
    sessionId,
    lotId: lotIdSchema,
    itemCode,
    artistName: name,
    title: name,
    creationYear: creationYear.optional(),
    sourceUrl: z.url({ protocol: /^https$/ }).max(1000),
    passages: z.array(lotPassageSchema).max(256),
  })
  .superRefine((row, ctx) => {
    const url = URL.parse(row.sourceUrl);
    if (!row.sessionId.startsWith(row.eventId + '-'))
      ctx.addIssue({ code: 'custom', path: ['sessionId'], message: 'Session outside the auction' });
    if (
      !url ||
      url.origin !== 'https://www.cguardian.com' ||
      url.username ||
      url.password ||
      url.hash ||
      url.pathname !== '/auctions/item-detail' ||
      url.searchParams.size !== 3 ||
      url.searchParams.get('auctionId') !== row.eventId.toUpperCase() ||
      url.searchParams.get('categoryId') !== row.sessionId.toUpperCase() ||
      url.searchParams.get('itemCode') !== String(row.itemCode)
    )
      ctx.addIssue({ code: 'custom', path: ['sourceUrl'], message: 'Catalogue source mismatch' });
    if (row.passages.reduce((n, p) => n + p.quote.length, 0) > 100000)
      ctx.addIssue({ code: 'custom', path: ['passages'], message: 'Catalogue too large' });
  });

export const lotVectorSchema = z
  .array(z.number().finite())
  .min(2)
  .max(2048)
  .refine(
    (v) => v.some((n) => Math.fround(n) !== 0) && v.every((n) => Number.isFinite(Math.fround(n))),
  );
export const lotDocumentSchema = lotRowSchema
  .safeExtend({
    contentHash: version,
    recordVersion: version,
    catalogueText: z.string().max(102000),
    embeddingModel: name.nullable(),
    embeddingKey: version.nullable(),
    vector: lotVectorSchema.nullable(),
  })
  .refine(
    (doc) =>
      (doc.embeddingKey === null) === (doc.vector === null) &&
      (doc.embeddingModel === null) === (doc.vector === null),
  );

export const lotRefSchema = z.strictObject({ lotId: lotIdSchema, recordVersion: version });
export const lotQuerySchema = z
  .strictObject({
    eventId: eventId.optional(),
    sessionId: sessionId.optional(),
    itemCode: itemCode.optional(),
    artistName: name.optional(),
    title: name.optional(),
    creationYear: creationYear.optional(),
    text: text.optional(),
    semanticText: text.optional(),
    exclude: z.array(lotIdSchema).max(50).default([]),
    limit: z.int().min(1).max(20).default(5),
  })
  .refine((q) => !q.eventId || !q.sessionId || q.sessionId.startsWith(q.eventId + '-'));

export type LotRow = z.infer<typeof lotRowSchema>;
export type LotDocument = z.infer<typeof lotDocumentSchema>;
export type LotReference = z.infer<typeof lotRefSchema>;
export type LotQuery = z.infer<typeof lotQuerySchema>;
export type LotEmbedding = {
  model: string;
  dimensions: number;
  embed(text: string, signal: AbortSignal): Promise<number[]>;
};
const rowFields = z.object(lotRowSchema.shape);
const strategy = 'guardian-passages-v1';
function normalize(value: string) {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\p{Zs}+/gu, ' ')
    .trim();
}

// Identical canonical form on stage and read. The digest is injected so the
// contract package stays independent of the worker and the Node crypto module.
export function lotFingerprint(
  row: LotRow,
  embedding: Pick<LotEmbedding, 'model' | 'dimensions'> | undefined,
  sha256: (text: string) => string,
) {
  const contentHash = sha256(JSON.stringify(rowFields.parse(row)));
  const model = embedding ? [embedding.model, embedding.dimensions] : null;
  const recordVersion = sha256(JSON.stringify([contentHash, strategy, model]));
  const catalogueText = row.passages.map((p) => normalize(p.quote)).join('\n');
  const artwork = [
    row.title,
    ...row.passages
      .filter((p) => p.kind === 'depiction' || p.kind === 'description')
      .map((p) => p.quote),
  ]
    .map(normalize)
    .join('\n');
  const embeddingKey = embedding ? sha256(JSON.stringify([artwork, strategy, model])) : null;
  return { contentHash, recordVersion, catalogueText, artwork, embeddingKey };
}

export function lotDocumentId(ref: LotReference) {
  return ref.lotId + '-' + ref.recordVersion;
}
