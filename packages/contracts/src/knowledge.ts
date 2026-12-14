import { z } from 'zod';
import { auctionIdSchema } from './auctions.js';
import { lotIdSchema } from './lots.js';

// An omitted dimension has no additional restriction. A restricted document
// may only be used when the corresponding question dimension is established.
export const policyAudienceSchema = z.strictObject({
  role: z.enum(['buyer', 'seller']).optional(),
  channel: z.enum(['onsite', 'online', 'phone', 'written', 'instant', 'simulcast']).optional(),
});
export type PolicyAudience = z.infer<typeof policyAudienceSchema>;

export const sessionScopeSchema = z.strictObject({
  kind: z.literal('session'),
  eventId: auctionIdSchema,
  sessionId: auctionIdSchema,
  lotId: lotIdSchema.optional(),
  ...policyAudienceSchema.shape,
});
export const knowledgeScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unknown') }),
  z.strictObject({ kind: z.literal('general'), ...policyAudienceSchema.shape }),
  z.strictObject({
    kind: z.literal('event'),
    eventId: auctionIdSchema,
    ...policyAudienceSchema.shape,
  }),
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
