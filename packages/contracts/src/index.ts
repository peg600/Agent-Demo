import { z } from 'zod';
export * from './auctions.js';
export * from './conversations.js';
export * from './workflows.js';
export * from './forms.js';
export * from './knowledge.js';
export * from './lots.js';

export const liveHealthSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('gard-api'),
});

export type LiveHealth = z.infer<typeof liveHealthSchema>;

const readinessCheckSchema = z.enum(['ok', 'missing', 'invalid', 'unavailable', 'not_checked']);
export const readyHealthSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  service: z.literal('gard-api'),
  checks: z.object({
    database: readinessCheckSchema,
    databaseSchema: readinessCheckSchema,
    checkpointDatabase: readinessCheckSchema,
    checkpointSchema: readinessCheckSchema,
    sessionConfig: readinessCheckSchema,
    modelConfig: readinessCheckSchema,
  }),
});

export type ReadyHealth = z.infer<typeof readyHealthSchema>;
