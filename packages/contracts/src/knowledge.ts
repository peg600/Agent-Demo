import { z } from 'zod';
import { auctionIdSchema } from './auctions.js';

export const sessionScopeSchema = z.strictObject({
  kind: z.literal('session'),
  eventId: auctionIdSchema,
  sessionId: auctionIdSchema,
});
export const knowledgeScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({ kind: z.literal('general') }),
  z.strictObject({ kind: z.literal('event'), eventId: auctionIdSchema }),
  sessionScopeSchema,
]);
export type KnowledgeScope = z.infer<typeof knowledgeScopeSchema>;

const sourceSchema = z
  .object({
    documentId: z.string().min(1).max(200),
    datasetId: z.string().min(1).max(200),
    title: z.string().min(1).max(300),
    version: z.string().min(1).max(100),
    url: z
      .url()
      .nullable()
      .refine((url) => url === null || ['http:', 'https:'].includes(new URL(url).protocol)),
    scope: knowledgeScopeSchema.optional(),
    approved: z.boolean(),
    effectiveAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .refine((s) => new Date(s.effectiveAt).getTime() < new Date(s.expiresAt).getTime());
export const sourceManifestSchema = z
  .object({ sources: z.array(sourceSchema).max(1000) })
  .strict()
  .refine((m) => new Set(m.sources.map((s) => s.documentId)).size === m.sources.length);
export type SourceManifest = z.infer<typeof sourceManifestSchema>;
