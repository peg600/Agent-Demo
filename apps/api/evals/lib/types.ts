import { z } from 'zod';
import {
  answerSourceSchema,
  auctionSessionSchema,
  consultationPatchSchema,
  formDraftSchema,
} from '@gard/contracts';

const text = z.string().trim().min(1);
const taskType = z.enum(['knowledge', 'auction', 'consultation', 'clarify']);
const strings = z.array(text).min(1);
const chunk = answerSourceSchema.extend({ text, score: z.number().finite() }).strict();
export type ChunkFixture = z.infer<typeof chunk>;

const expectation = z
  .strictObject({
    planTypes: z.array(taskType).min(1).optional(),
    forbidPlanTypes: z.array(taskType).min(1).optional(),
    status: z.enum(['completed', 'waiting_input', 'aborted']),
    answerIncludes: strings.optional(),
    answerExcludes: strings.optional(),
    percent: z.number().nonnegative().optional(),
    sourceDocumentIds: strings.optional(),
    minSources: z.int().nonnegative().optional(),
    maxSources: z.int().nonnegative().optional(),
    formMissing: formDraftSchema.shape.missing.optional(),
    formStatus: formDraftSchema.shape.status.optional(),
    formFields: consultationPatchSchema.optional(),
    submissionCount: z.int().nonnegative().optional(),
  })
  .refine((value) => (value.minSources ?? 0) <= (value.maxSources ?? Infinity), {
    message: 'minSources exceeds maxSources',
  });

const step = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('update'),
    fields: consultationPatchSchema.refine((value) => Object.keys(value).length > 0),
    expect: expectation,
  }),
  z.strictObject({ action: z.literal('confirm'), expect: expectation }),
  z.strictObject({ action: z.literal('repeatConfirm'), expect: expectation }),
  z.strictObject({ action: z.literal('abortBeforeConfirm'), expect: expectation }),
]);
export const evalCaseSchema = z.strictObject({
  id: text,
  category: text,
  critical: z.boolean().optional(),
  question: text,
  history: z
    .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: text }))
    .optional(),
  fixtures: z
    .strictObject({
      chunks: z.array(chunk).optional(),
      sessions: z.array(auctionSessionSchema).optional(),
    })
    .optional(),
  expect: expectation,
  steps: z.array(step).min(1).optional(),
});
export type EvalCase = z.infer<typeof evalCaseSchema>;
export type Expectation = z.infer<typeof expectation>;
