import { sql } from 'drizzle-orm';
import {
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
} from 'drizzle-orm/pg-core';

const schema = pgSchema('app');
const time = (name: string) => timestamp(name, { withTimezone: true });

// Job progress is derived from item counts in one snapshot. No second status
// column to drift when two ingestion workers finish different items together.
export const ingestionJobs = schema.table('ingestion_jobs', {
  id: uuid('id').primaryKey(),
  requestKey: text('request_key').notNull().unique(),
  inputHash: text('input_hash').notNull(),
  strategy: text('strategy').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  cancelledAt: time('cancelled_at'),
});

export const ingestionItems = schema.table(
  'ingestion_items',
  {
    id: uuid('id').primaryKey(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => ingestionJobs.id),
    sourceKey: text('source_key').notNull(),
    documentIndex: integer('document_index').notNull(),
    contentHash: text('content_hash').notNull(),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    leaseToken: uuid('lease_token'),
    leaseUntil: time('lease_until'),
    errorCode: text('error_code'),
    updatedAt: time('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ingestion_items_source_idx').on(t.jobId, t.sourceKey),
    index('ingestion_items_claim_idx').on(t.jobId, t.status, t.leaseUntil, t.documentIndex),
    check('ingestion_item_identity', sql`${t.documentIndex} >= 0 AND ${t.attempts} >= 0`),
    check(
      'ingestion_item_status',
      sql`${t.status} in ('queued','processing','staged','needs_review','failed','cancelled')`,
    ),
    check(
      'ingestion_item_lease',
      sql`(${t.status}='processing') = (${t.leaseToken} IS NOT NULL)
    AND (${t.leaseToken} IS NULL) = (${t.leaseUntil} IS NULL)`,
    ),
    check('ingestion_item_failure', sql`(${t.status}='failed') = (${t.errorCode} IS NOT NULL)`),
  ],
);

export const ingestionSteps = schema.table(
  'ingestion_steps',
  {
    itemId: uuid('item_id')
      .notNull()
      .references(() => ingestionItems.id),
    attempt: integer('attempt').notNull(),
    stage: text('stage').notNull(),
    inputHash: text('input_hash').notNull(),
    status: text('status').notNull(),
    output: jsonb('output'),
    startedAt: time('started_at').notNull().defaultNow(),
    finishedAt: time('finished_at'),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.attempt, t.stage] }),
    check('ingestion_step_attempt', sql`${t.attempt} > 0`),
    check(
      'ingestion_step_stage',
      sql`${t.stage} in ('segment','quality','lot_extract','lot_embed','lot_stage')`,
    ),
    check(
      'ingestion_step_status',
      sql`${t.status} in ('running','completed','failed','interrupted','cancelled')`,
    ),
    check('ingestion_step_finished', sql`(${t.status}='running') = (${t.finishedAt} IS NULL)`),
    check('ingestion_step_output', sql`(${t.status}='completed') = (${t.output} IS NOT NULL)`),
  ],
);

// 0011 remains a read-only shadow comparison. Only this fenced head determines
// what the customer can see. Its revision also advances on withdrawal.
export const releaseHeads = schema.table(
  'release_heads',
  {
    sourceKey: text('source_key').primaryKey(),
    currentId: text('current_id'),
    revision: integer('revision').notNull().default(0),
  },
  (t) => [check('release_revision', sql`${t.revision} >= 0`)],
);

export const releaseVersions = schema.table(
  'release_versions',
  {
    id: text('id').primaryKey(),
    sourceKey: text('source_key')
      .notNull()
      .references(() => releaseHeads.sourceKey),
    kind: text('kind').notNull(),
    ref: jsonb('ref').notNull(),
    metadata: jsonb('metadata').notNull(),
    revision: integer('revision').notNull(),
    priorId: text('prior_id'),
    catalogueKey: text('catalogue_key'),
    status: text('status').notNull().default('verified'),
    effectiveAt: time('effective_at').notNull(),
    expiresAt: time('expires_at').notNull(),
    createdAt: time('created_at').notNull().defaultNow(),
    approvedAt: time('approved_at'),
    publishedAt: time('published_at'),
    withdrawnAt: time('withdrawn_at'),
    cleanupAt: time('cleanup_at'),
  },
  (t) => [
    check('release_kind', sql`${t.kind} in ('lot','document')`),
    check(
      'release_status',
      sql`${t.status} in ('verified','approved','published','withdrawn','superseded')`,
    ),
    check('release_window', sql`${t.effectiveAt}<${t.expiresAt} AND ${t.revision} >= 0`),
    check('release_approval', sql`${t.status}='verified' OR ${t.approvedAt} IS NOT NULL`),
    uniqueIndex('release_active_source')
      .on(t.sourceKey)
      .where(sql`${t.status}='published'`),
    uniqueIndex('release_active_lot')
      .on(t.catalogueKey)
      .where(sql`${t.status}='published' AND ${t.catalogueKey} IS NOT NULL`),
    index('release_history').on(t.sourceKey, t.revision),
    index('release_disposition').on(t.kind, t.status, t.cleanupAt),
  ],
);

export const ingestionFiles = schema.table('ingestion_files', {
  itemId: uuid('item_id')
    .primaryKey()
    .references(() => ingestionItems.id),
  input: jsonb('input').notNull(),
  releaseId: text('release_id').references(() => releaseVersions.id),
  datasetId: text('dataset_id'),
  disposedAt: time('disposed_at'),
  supersedes: uuid('supersedes').references(() => ingestionItems.id),
});

// One append-only reservation per attempt, across restarts and lease takeovers.
// The private artifact is not part of job status, diagnostics or model traces.
export const ingestionActions = schema.table(
  'ingestion_actions',
  {
    itemId: uuid('item_id')
      .notNull()
      .references(() => ingestionItems.id),
    sequence: integer('sequence').notNull(),
    attempt: integer('attempt').notNull(),
    kind: text('kind').notNull(),
    operation: text('operation').notNull(),
    inputHash: text('input_hash').notNull(),
    resultCode: text('result_code'),
    artifact: jsonb('artifact'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    startedAt: time('started_at').notNull().defaultNow(),
    finishedAt: time('finished_at'),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.sequence] }),
    check('ingestion_action_kind', sql`${t.kind} in ('model','tool','event')`),
    check('ingestion_action_identity', sql`${t.sequence}>0 AND ${t.attempt}>0`),
    check('ingestion_action_terminal', sql`(${t.resultCode} IS NULL)=(${t.finishedAt} IS NULL)`),
  ],
);
