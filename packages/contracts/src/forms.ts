import { z } from 'zod';
import { auctionIdSchema } from './auctions.js';

export const consultationFieldsSchema = z
  .object({
    name: z.string().trim().min(1).max(80).nullable(),
    contact: z.string().trim().min(3).max(120).nullable(),
    auctionSessionId: auctionIdSchema.nullable(),
    question: z.string().trim().min(1).max(2000).nullable(),
    consent: z.boolean().nullable(),
  })
  .strict();
export const consultationPatchSchema = consultationFieldsSchema.partial().strict();
export const consultationReceiptSchema = z.object({
  id: z.uuid(),
  draftId: z.uuid(),
  reference: z.string(),
  submittedAt: z.iso.datetime({ offset: true }),
  isDemo: z.literal(true),
});
export const formDraftSchema = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  conversationId: z.uuid(),
  fields: consultationFieldsSchema,
  version: z.number().int().positive(),
  confirmedVersion: z.number().int().positive().nullable(),
  status: z.enum(['collecting', 'ready', 'submitted', 'cancelled']),
  missing: z.array(z.enum(['name', 'contact', 'auctionSessionId', 'question', 'consent'])),
  receipt: consultationReceiptSchema.nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export const formDraftResponseSchema = z.object({ data: formDraftSchema });
const resumeBase = {
  requestId: z.uuid(),
  interruptId: z.string().min(1).max(200),
  expectedVersion: z.number().int().positive(),
};
export const resumeFormSchema = z.discriminatedUnion('action', [
  z
    .object({
      ...resumeBase,
      action: z.literal('update'),
      text: z.string().trim().min(1).max(4000).optional(),
      fields: consultationPatchSchema.optional(),
    })
    .strict()
    .refine((v) => !!v.text || (!!v.fields && Object.keys(v.fields).length > 0), '请输入补充信息'),
  z.object({ ...resumeBase, action: z.literal('confirm'), confirmed: z.literal(true) }).strict(),
]);
export type ConsultationFields = z.infer<typeof consultationFieldsSchema>;
export type ConsultationPatch = z.infer<typeof consultationPatchSchema>;
export type ConsultationReceipt = z.infer<typeof consultationReceiptSchema>;
export type FormDraft = z.infer<typeof formDraftSchema>;
export type ResumeFormInput = z.infer<typeof resumeFormSchema>;
