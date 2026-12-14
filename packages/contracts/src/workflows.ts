import { z } from 'zod';

export const knowledgeUnavailableAnswer =
  '当前知识库中没有找到足够且有效的资料，暂时无法确认。请补充具体问题，或以官方最新说明为准。';

export const answerSourceSchema = z.object({
  id: z.string().min(1).max(200),
  documentId: z.string().min(1).max(200),
  title: z.string().max(300),
  url: z.url().nullable(),
  version: z.string().max(100),
  excerpt: z.string().max(2000),
});
export const runStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_input',
  'completed',
  'failed',
  'cancelled',
]);
export const workflowRunSchema = z.object({
  id: z.uuid(),
  conversationId: z.uuid(),
  userMessageId: z.uuid(),
  status: runStatusSchema,
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  responseDeadlineAt: z.iso.datetime({ offset: true }).nullable().optional(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  lastEventSequence: z.number().int().nonnegative(),
  interruptId: z.string().nullable().default(null),
  formDraftId: z.uuid().nullable().optional(),
  retryableQuestion: z.boolean().optional(),
  retryableTasks: z.array(z.object({ taskId: z.string(), question: z.string() })).optional(),
  retryableForm: z.boolean().optional(),
  formResumeMessageId: z.uuid().nullable().optional(),
});
export const runEventTypeSchema = z.enum([
  'run.started',
  'plan.ready',
  'task.started',
  'task.completed',
  'answer.preview',
  'answer.preview.feedback',
  'answer.preview.no_evidence',
  'answer.delta',
  'answer.no_evidence',
  'answer.feedback',
  'source',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'form.updated',
  'run.waiting_input',
]);
export const runEventSchema = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  seq: z.number().int().positive(),
  type: runEventTypeSchema,
  message: z.string().max(20000).nullable(),
  taskId: z.string().max(80).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export const workflowRunResponseSchema = z.object({ data: workflowRunSchema });
export const resumeRunResponseSchema = z.object({
  data: workflowRunSchema,
  duplicate: z.boolean(),
});
export const conversationEventSchema = runEventSchema.extend({
  conversationSeq: z.number().int().positive(),
  userMessageId: z.uuid(),
});
export type ConversationEvent = z.infer<typeof conversationEventSchema>;
export const workflowRunsResponseSchema = z.object({
  data: z.array(workflowRunSchema),
  eventCursor: z.number().int().nonnegative(),
  previews: z.array(runEventSchema),
});
export const runEventsQuerySchema = z
  .object({ after: z.coerce.number().int().min(0).max(2147483647).default(0) })
  .strict();
export type AnswerSource = z.infer<typeof answerSourceSchema>;
export type WorkflowRun = z.infer<typeof workflowRunSchema>;
export type RunEvent = z.infer<typeof runEventSchema>;
export type RunEventType = z.infer<typeof runEventTypeSchema>;

const target = z.strictObject({
  runId: z.uuid(),
  taskId: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/),
  version: z.int().positive(),
});
export const clarificationSchema = target.extend({
  question: z.string().min(1).max(2000),
  expiresAt: z.iso.datetime({ offset: true }),
  choices: z
    .array(z.strictObject({ id: z.uuid(), label: z.string().min(1).max(800) }))
    .min(1)
    .max(20),
});
export const clarificationChoiceRequestSchema = target.extend({ choiceId: z.uuid() });
export const clarificationListResponseSchema = z.strictObject({
  data: z.array(clarificationSchema),
});
export const clarificationChoiceResponseSchema = z.strictObject({ runId: z.uuid() });
export type Clarification = z.infer<typeof clarificationSchema>;
export type ClarificationChoiceRequest = z.infer<typeof clarificationChoiceRequestSchema>;
