import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

// Business tables belong here; LangGraph checkpoint tables are managed separately.
export const appSchema = pgSchema('app');
export * from './ingestion-schema.js';

export const visitors = appSchema.table('visitors', {
  id: uuid('id').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const visitorSessions = appSchema.table(
  'visitor_sessions',
  {
    tokenDigest: text('token_digest').primaryKey(),
    visitorId: uuid('visitor_id')
      .notNull()
      .references(() => visitors.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('visitor_sessions_visitor_idx').on(t.visitorId),
    index('visitor_sessions_expiry_idx').on(t.expiresAt),
    check('visitor_sessions_expiry_order', sql`${t.expiresAt} > ${t.createdAt}`),
  ],
);

export const conversations = appSchema.table(
  'conversations',
  {
    id: uuid('id').primaryKey(),
    visitorId: uuid('visitor_id')
      .notNull()
      .references(() => visitors.id, { onDelete: 'cascade' }),
    clientConversationId: uuid('client_conversation_id').notNull(),
    title: text('title').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    messageCount: integer('message_count').notNull().default(0),
    nextSequence: integer('next_sequence').notNull().default(1),
  },
  (t) => [
    uniqueIndex('conversations_visitor_client_idx').on(t.visitorId, t.clientConversationId),
    index('conversations_visitor_updated_idx').on(t.visitorId, t.updatedAt, t.id),
    check('conversations_count', sql`${t.messageCount} >= 0 AND ${t.nextSequence} > 0`),
  ],
);

export const messages = appSchema.table(
  'messages',
  {
    id: uuid('id').primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    clientMessageId: uuid('client_message_id'),
    role: text('role').notNull(),
    content: text('content').notNull(),
    sequence: integer('sequence').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    runId: uuid('run_id').references((): AnyPgColumn => workflowRuns.id, { onDelete: 'set null' }),
    sources: jsonb('sources').notNull().default([]),
    outputKey: text('output_key').notNull().default('final'),
    chatFollowUp: text('chat_follow_up'),
  },
  (t) => [
    uniqueIndex('messages_conversation_client_idx').on(t.conversationId, t.clientMessageId),
    uniqueIndex('messages_conversation_sequence_idx').on(t.conversationId, t.sequence),
    uniqueIndex('messages_assistant_run_output_idx')
      .on(t.runId, t.outputKey)
      .where(sql`${t.role} = 'assistant'`),
    check('messages_sequence', sql`${t.sequence} > 0`),
    check('messages_role', sql`${t.role} in ('user', 'assistant', 'system')`),
  ],
);

export const workflowRuns = appSchema.table(
  'workflow_runs',
  {
    id: uuid('id').primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userMessageId: uuid('user_message_id')
      .notNull()
      .references((): AnyPgColumn => messages.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('queued'),
    input: text('input').notNull(),
    history: jsonb('history').notNull().default([]),
    graphVersion: text('graph_version').notNull().default('agent-v2'),
    executionMode: text('execution_mode').notNull().default('standard'),
    checkpointId: uuid('checkpoint_id'),
    interruptId: text('interrupt_id'),
    pendingResume: jsonb('pending_resume'),
    resumeCount: integer('resume_count').notNull().default(0),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    responseDeadlineAt: timestamp('response_deadline_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    taskToolCalls: integer('task_tool_calls').notNull().default(0),
    runtimeModelCalls: integer('runtime_model_calls').notNull().default(0),
    runtimeToolCalls: integer('runtime_tool_calls').notNull().default(0),
    nextEventSequence: integer('next_event_sequence').notNull().default(1),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('workflow_runs_message_idx').on(t.userMessageId),
    uniqueIndex('workflow_runs_active_conversation_idx')
      .on(t.conversationId)
      .where(sql`${t.status} in ('queued', 'running')`),
    index('workflow_runs_claim_idx').on(t.status, t.leaseUntil, t.createdAt),
    index('workflow_runs_response_deadline_idx')
      .on(t.responseDeadlineAt)
      .where(
        sql`${t.status} in ('queued', 'running') AND ${t.pendingResume} IS NULL AND ${t.responseDeadlineAt} IS NOT NULL`,
      ),
    index('workflow_runs_conversation_idx').on(t.conversationId, t.createdAt),
    check(
      'workflow_runs_status',
      sql`${t.status} in ('queued', 'running', 'waiting_input', 'completed', 'failed', 'cancelled')`,
    ),
    check('workflow_runs_counts', sql`${t.attempts} >= 0 AND ${t.nextEventSequence} > 0`),
    check(
      'workflow_runtime_counts',
      sql`${t.runtimeModelCalls} >= 0 AND ${t.runtimeToolCalls} >= 0`,
    ),
    check('workflow_runs_execution_mode', sql`${t.executionMode} in ('standard', 'read_only')`),
    check('workflow_runs_retired_graph', sql`${t.graphVersion} <> 'qa-v1'`),
  ],
);

export const workflowTasks = appSchema.table(
  'workflow_tasks',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id').notNull(),
    displayOrder: integer('display_order').notNull(),
    plan: jsonb('plan').notNull(),
    checkpointId: uuid('checkpoint_id').notNull(),
    responseDeadlineAt: timestamp('response_deadline_at', { withTimezone: true }),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    result: jsonb('result'),
    clarification: jsonb('clarification'),
    choiceVersion: integer('choice_version').notNull().default(0),
    published: boolean('published').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.taskId] }),
    uniqueIndex('workflow_tasks_order_idx').on(t.runId, t.displayOrder),
    index('workflow_tasks_active_deadline_idx')
      .on(t.responseDeadlineAt, t.runId)
      .where(sql`${t.status} in ('queued','running')`),
    check(
      'workflow_tasks_status',
      sql`${t.status} in ('queued','running','waiting_input','succeeded','failed','blocked','skipped','cancelled')`,
    ),
    check('workflow_tasks_order', sql`${t.displayOrder} >= 0 AND ${t.displayOrder} < 5`),
  ],
);

export const formDrafts = appSchema.table(
  'form_drafts',
  {
    id: uuid('id').primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    fields: jsonb('fields').notNull(),
    version: integer('version').notNull().default(1),
    confirmedVersion: integer('confirmed_version'),
    status: text('status').notNull().default('collecting'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('form_drafts_run_idx').on(t.runId),
    uniqueIndex('form_drafts_open_conversation_idx')
      .on(t.conversationId)
      .where(sql`${t.status} in ('collecting', 'ready')`),
    check(
      'form_drafts_status',
      sql`${t.status} in ('collecting', 'ready', 'submitted', 'cancelled')`,
    ),
    check(
      'form_drafts_version',
      sql`${t.version} > 0 AND (${t.confirmedVersion} IS NULL OR ${t.confirmedVersion} = ${t.version})`,
    ),
  ],
);

export const consultations = appSchema.table(
  'consultations',
  {
    id: uuid('id').primaryKey(),
    draftId: uuid('draft_id')
      .notNull()
      .references(() => formDrafts.id, { onDelete: 'restrict' }),
    reference: text('reference').notNull(),
    fields: jsonb('fields').notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('consultations_draft_idx').on(t.draftId),
    uniqueIndex('consultations_reference_idx').on(t.reference),
  ],
);

export const idempotencyRequests = appSchema.table(
  'idempotency_requests',
  {
    id: uuid('id').primaryKey(),
    visitorId: uuid('visitor_id')
      .notNull()
      .references(() => visitors.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    requestId: text('request_id').notNull(),
    requestHash: text('request_hash').notNull(),
    result: jsonb('result').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('idempotency_requests_scope_idx').on(t.visitorId, t.runId, t.scope, t.requestId),
  ],
);

export const runEvents = appSchema.table(
  'run_events',
  {
    id: uuid('id').primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').notNull(),
    conversationSeq: integer('conversation_seq').notNull(),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    message: text('message'),
    taskId: text('task_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('run_events_sequence_idx').on(t.runId, t.seq),
    uniqueIndex('run_events_conversation_seq_idx').on(t.conversationId, t.conversationSeq),
    check('run_events_sequence', sql`${t.seq} > 0`),
  ],
);

// Event producers also hold run locks. Keep the ordering lock independent of the
// conversation row used to serialize chat messages and form changes.
export const conversationEventCursors = appSchema.table('conversation_event_cursors', {
  conversationId: uuid('conversation_id')
    .primaryKey()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  lastSeq: integer('last_seq').notNull().default(0),
});

export const auctionEvents = appSchema.table(
  'auction_events',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    city: text('city').notNull(),
    venue: text('venue').notNull(),
    address: text('address').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'string' }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true, mode: 'string' }).notNull(),
    previewStartsAt: timestamp('preview_starts_at', {
      withTimezone: true,
      mode: 'string',
    }),
    previewEndsAt: timestamp('preview_ends_at', { withTimezone: true, mode: 'string' }),
    description: text('description').notNull(),
    isDemo: boolean('is_demo').notNull().default(true),
    sourceNote: text('source_note').notNull(),
    sourceUrl: text('source_url'),
  },
  (t) => [
    check('auction_events_time_order', sql`${t.endsAt} > ${t.startsAt}`),
    check('auction_events_preview_order', sql`${t.previewEndsAt} > ${t.previewStartsAt}`),
    index('auction_events_city_start_idx').on(t.city, t.startsAt),
  ],
);

export const auctions = appSchema.table(
  'auctions',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => auctionEvents.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    category: text('category').notNull(),
    subjects: text('subjects')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'string' }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true, mode: 'string' }).notNull(),
    hall: text('hall'),
    lotCount: integer('lot_count'),
    description: text('description').notNull(),
    isDemo: boolean('is_demo').notNull().default(true),
    sourceNote: text('source_note').notNull(),
    sourceUrl: text('source_url'),
  },
  (t) => [
    check('auctions_time_order', sql`${t.endsAt} > ${t.startsAt}`),
    check('auctions_nonnegative_lots', sql`${t.lotCount} >= 0`),
    check(
      'auctions_category',
      sql`${t.category} in ('painting', 'porcelain', 'jewelry', 'wine', 'books', 'contemporary', 'other')`,
    ),
    index('auctions_event_start_idx').on(t.eventId, t.startsAt),
    index('auctions_category_start_idx').on(t.category, t.startsAt),
  ],
);

// Shadow inventory only. No row in this first migration can become a live source.
export const knowledgeSources = appSchema.table(
  'knowledge_sources',
  {
    sourceKey: text('source_key').primaryKey(),
    currentVersionId: text('current_version_id'),
  },
  (t) => [check('knowledge_shadow_only', sql`${t.currentVersionId} IS NULL`)],
);

export const knowledgeVersions = appSchema.table(
  'knowledge_versions',
  {
    versionId: text('version_id').primaryKey(),
    sourceKey: text('source_key')
      .notNull()
      .references(() => knowledgeSources.sourceKey),
    version: text('version').notNull(),
    title: text('title').notNull(),
    url: text('url'),
    sourceRef: text('source_ref').notNull(),
    contentHash: text('content_hash').notNull(),
    strategyVersion: text('strategy_version').notNull(),
    modelVersion: text('model_version').notNull(),
    scope: jsonb('scope').notNull(),
    approved: boolean('approved').notNull(),
    effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    status: text('status').notNull().default('shadow'),
  },
  (t) => [
    uniqueIndex('knowledge_source_version_idx').on(t.sourceKey, t.versionId),
    check('knowledge_version_period', sql`${t.effectiveAt}<${t.expiresAt}`),
    check('knowledge_version_status', sql`${t.status}='shadow'`),
  ],
);

export const knowledgeIndexRefs = appSchema.table(
  'knowledge_index_refs',
  {
    versionId: text('version_id')
      .notNull()
      .references(() => knowledgeVersions.versionId),
    datasetId: text('dataset_id').notNull(),
    documentId: text('document_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.versionId, t.datasetId, t.documentId] })],
);
