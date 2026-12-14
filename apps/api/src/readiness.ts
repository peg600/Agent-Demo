import type { ReadyHealth } from '@gard/contracts';
import { readModelBaseUrl } from './adapters/deepseek.js';
import { createLazyPool } from './db/pool.js';
import { readConversationConfig } from './routes/conversations.js';

// A zero-row read still resolves current columns, tables and read privileges.
// Independent UNION branches avoid planning joins across unrelated tables.
// 0012 changes the online status constraint without adding an online column.
// Check the constraint directly so the API needs no access to the offline queue.
const businessSchema = `
  WITH required_columns AS (
  SELECT m.chat_follow_up, r.checkpoint_id, r.pending_resume, r.response_deadline_at
  FROM app.messages m
  CROSS JOIN app.workflow_runs r
  WHERE r.execution_mode IN ('standard', 'read_only')
  UNION ALL SELECT runtime_model_calls::text, NULL, to_jsonb(runtime_tool_calls), NULL FROM app.workflow_runs
  UNION ALL SELECT plan::text, checkpoint_id, result, response_deadline_at FROM app.workflow_tasks
  UNION ALL SELECT choice_version::text, NULL, clarification, NULL FROM app.workflow_tasks
  UNION ALL SELECT current_id, NULL, NULL, NULL FROM app.release_heads
  UNION ALL SELECT status, NULL, ref, expires_at FROM app.release_versions
  UNION ALL SELECT conversation_seq::text, conversation_id, NULL, NULL FROM app.run_events
  UNION ALL SELECT last_seq::text, conversation_id, NULL, NULL FROM app.conversation_event_cursors
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.conversations
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.visitors
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.visitor_sessions
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.form_drafts
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.consultations
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.idempotency_requests
  UNION ALL SELECT NULL, NULL, NULL, NULL FROM app.auction_events
  UNION ALL SELECT subjects[1], NULL, NULL, NULL FROM app.auctions
  LIMIT 0)
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'app.workflow_tasks'::regclass AND conname = 'workflow_tasks_status'
      AND contype = 'c' AND pg_catalog.pg_get_constraintdef(oid) LIKE '%''skipped''%'
  ) AS supports_skip FROM (SELECT count(*) FROM required_columns) AS checked`;
const checkpointSchema = `
  SELECT w.task_path
  FROM workflow.checkpoint_writes w
  UNION ALL SELECT NULL FROM workflow.checkpoint_blobs
  UNION ALL SELECT NULL FROM workflow.checkpoint_migrations
  UNION ALL SELECT NULL FROM workflow.checkpoints
  LIMIT 0`;

const probeLimits = {
  max: 1,
  connectionTimeoutMillis: 1000,
  statement_timeout: 800,
  query_timeout: 1000,
  idleTimeoutMillis: 5000,
};

type ProbePool = ReturnType<typeof createLazyPool>;
type Check = ReadyHealth['checks']['database'];

function schemaMissing(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    ['3F000', '42P01', '42703'].some((code) => code === error.code)
  );
}

async function inspectDatabase(
  configured: string | undefined,
  pool: ProbePool,
  sql: string,
): Promise<{ connection: Check; schema: Check }> {
  if (!configured?.trim()) return { connection: 'missing', schema: 'not_checked' };
  let client;
  try {
    client = await pool.get().connect();
  } catch {
    return { connection: 'unavailable', schema: 'not_checked' };
  }
  let discard = false;
  try {
    const result = await client.query<{ supports_skip?: boolean }>(sql);
    if (sql === businessSchema && !result.rows[0]?.supports_skip)
      return { connection: 'ok', schema: 'missing' };
    return { connection: 'ok', schema: 'ok' };
  } catch (error) {
    discard = true;
    return { connection: 'ok', schema: schemaMissing(error) ? 'missing' : 'unavailable' };
  } finally {
    client.release(discard);
  }
}

function sessionConfig(env: NodeJS.ProcessEnv): Check {
  if (!env.SESSION_SECRET?.trim()) return 'missing';
  try {
    readConversationConfig(env);
    return 'ok';
  } catch {
    return 'invalid';
  }
}

function modelConfig(env: NodeJS.ProcessEnv): Check {
  if (!env.DEEPSEEK_API_KEY?.trim()) return 'missing';
  try {
    readModelBaseUrl(env);
    return 'ok';
  } catch {
    return 'invalid';
  }
}

export function createReadiness(
  env: NodeJS.ProcessEnv = process.env,
  pools?: {
    business: ProbePool;
    checkpoints: ProbePool;
  },
) {
  const business = pools?.business ?? createLazyPool(() => env.DATABASE_URL, probeLimits);
  const checkpoints =
    pools?.checkpoints ?? createLazyPool(() => env.CHECKPOINT_DATABASE_URL, probeLimits);
  return {
    async check(): Promise<ReadyHealth> {
      const [db, checkpoint] = await Promise.all([
        inspectDatabase(env.DATABASE_URL, business, businessSchema),
        inspectDatabase(env.CHECKPOINT_DATABASE_URL, checkpoints, checkpointSchema),
      ]);
      const checks = {
        database: db.connection,
        databaseSchema: db.schema,
        checkpointDatabase: checkpoint.connection,
        checkpointSchema: checkpoint.schema,
        sessionConfig: sessionConfig(env),
        modelConfig: modelConfig(env),
      };
      return {
        status: Object.values(checks).every((check) => check === 'ok') ? 'ready' : 'not_ready',
        service: 'gard-api',
        checks,
      };
    },
    async close() {
      await Promise.all([business.close(), checkpoints.close()]);
    },
  };
}
