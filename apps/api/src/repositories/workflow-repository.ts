import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  runEventSchema,
  workflowRunSchema,
  resumeFormSchema,
  type WorkflowRun,
} from '@gard/contracts';
import { integerSetting } from '../agent/errors.js';
import { responseDeadline, type WorkflowRepository } from '../agent/ports.js';
import {
  previousSelection,
  applyChoice,
  staleChoice,
  pendingChoices,
  currentEvidence,
} from './query-choices.js';
import { createLazyPool } from '../db/pool.js';
import { ConversationError, unauthenticated } from './conversation-repository.js';

import {
  completedTaskAnswer,
  createTaskRepository,
  taskAnswerSchema as answerSchema,
  workflowEvent as event,
  type TaskFailure,
} from './workflow-task-repository.js';

const missing = () => new ConversationError(404, 'RUN_NOT_FOUND', '未找到该运行。');
const readRetryAvailable =
  () => `r.task_tool_calls<${integerSetting(process.env, 'MAX_TOOL_CALLS_PER_RUN', 8, 8)} AND NOT EXISTS (
  SELECT 1 FROM app.idempotency_requests i WHERE i.run_id=r.id AND i.scope='chat.retry'
    AND i.visitor_id=(SELECT visitor_id FROM app.conversations WHERE id=r.conversation_id)
  OFFSET 2 LIMIT 1)`;
const columns =
  () => `r.id, r.conversation_id AS "conversationId", r.user_message_id AS "userMessageId", r.status,
   r.created_at AS "createdAt", r.updated_at AS "updatedAt", r.error_code AS "errorCode",
   r.error_message AS "errorMessage", r.next_event_sequence - 1 AS "lastEventSequence",
   r.interrupt_id AS "interruptId", r.response_deadline_at AS "responseDeadlineAt",
   (SELECT d.id FROM app.form_drafts d WHERE d.run_id = r.id) AS "formDraftId",
   ((r.status = 'failed' AND r.execution_mode = 'read_only' AND NOT EXISTS (SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id) AND EXISTS (
      SELECT 1 FROM app.messages m WHERE m.id = r.user_message_id AND m.chat_follow_up IS NOT NULL
    )) OR (r.status IN ('failed','waiting_input') AND ${readRetryAvailable()} AND EXISTS (
      SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id AND t.status='failed' AND t.plan->>'type'<>'consultation'
    ))) AS "retryableQuestion",
   CASE WHEN r.status IN ('failed','waiting_input') AND ${readRetryAvailable()} THEN COALESCE((
      SELECT jsonb_agg(jsonb_build_object('taskId',t.task_id,'question',CASE WHEN t.plan->>'visibility'='internal' THEN '重新核对拍场' ELSE t.plan->>'question' END) ORDER BY t.display_order)
      FROM app.workflow_tasks t WHERE t.run_id=r.id AND t.status='failed' AND t.plan->>'type'<>'consultation'
    ),'[]'::jsonb) ELSE '[]'::jsonb END AS "retryableTasks",
   (r.status = 'failed' AND r.error_code IS NOT DISTINCT FROM 'FORM_RECOVERY_PAUSED') AS "retryableForm",
   CASE WHEN r.error_code = 'FORM_RECOVERY_PAUSED' THEN
     (SELECT m.id FROM app.messages m WHERE m.run_id = r.id AND m.chat_follow_up IS NOT NULL
       AND m.client_message_id::text = r.pending_resume->>'requestId')
   END AS "formResumeMessageId"`;
type RunRow = Omit<WorkflowRun, 'createdAt' | 'updatedAt' | 'responseDeadlineAt'> & {
  createdAt: Date;
  updatedAt: Date;
  responseDeadlineAt?: Date | null;
};
function run(row: RunRow): WorkflowRun {
  return workflowRunSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    responseDeadlineAt: row.responseDeadlineAt?.toISOString() ?? row.responseDeadlineAt,
  });
}
const historySchema = z
  .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }))
  .max(20);
const timeoutCode = 'RUN_TIMEOUT';
const timeoutMessage = '这次未能及时回答，请重试。';

export function createWorkflowRepository(pool = createLazyPool()): WorkflowRepository {
  async function transaction<T>(
    work: (client: PoolClient) => Promise<T>,
    readOnly = false,
  ): Promise<T> {
    const client = await pool.get().connect();
    try {
      await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  async function owner(client: PoolClient, digest: string, now: Date) {
    const result = await client.query<{ id: string }>(
      'SELECT visitor_id AS id FROM app.visitor_sessions WHERE token_digest = $1 AND expires_at > $2',
      [digest, now],
    );
    if (!result.rows[0]) throw unauthenticated();
    return result.rows[0].id;
  }
  async function owned(client: PoolClient, digest: string, id: string, now: Date, lock = false) {
    const visitor = await owner(client, digest, now);
    const result = await client.query<RunRow>(
      `SELECT ${columns()} FROM app.workflow_runs r JOIN app.conversations c ON c.id = r.conversation_id WHERE r.id = $1 AND c.visitor_id = $2${lock ? ' FOR UPDATE OF r' : ''}`,
      [id, visitor],
    );
    if (!result.rows[0]) throw missing();
    return { ...result.rows[0], visitor };
  }
  async function leased(
    client: PoolClient,
    id: string,
    token: string,
    now: Date,
    enforceDeadline = false,
  ) {
    const result = await client.query<{ conversationId: string; resumePending: boolean }>(
      `SELECT conversation_id AS "conversationId", pending_resume IS NOT NULL AS "resumePending" FROM app.workflow_runs
       WHERE id = $1 AND lease_token = $2 AND status = 'running' AND lease_until > $3
       ${enforceDeadline ? 'AND (response_deadline_at IS NULL OR response_deadline_at > $3 OR pending_resume IS NOT NULL)' : ''}
       FOR UPDATE`,
      [id, token, now],
    );
    return result.rows[0];
  }
  async function saveAnswerMessage(
    client: PoolClient,
    id: string,
    conversationId: string,
    answer: z.infer<typeof answerSchema>,
    now: Date,
    revise: boolean,
  ) {
    // A partial answer and its later retry share one history message and sequence.
    const replaced =
      revise &&
      (
        await client.query(
          "UPDATE app.messages SET content=$2,sources=$3::jsonb WHERE run_id=$1 AND role='assistant' AND output_key='final' RETURNING id",
          [id, answer.answer, JSON.stringify(answer.sources)],
        )
      ).rowCount;
    if (!replaced) {
      const conversation = await client.query<{ sequence: number }>(
        'SELECT next_sequence AS sequence FROM app.conversations WHERE id = $1 FOR UPDATE',
        [conversationId],
      );
      const sequence = conversation.rows[0]?.sequence;
      if (!sequence || sequence >= 2147483647)
        throw new ConversationError(409, 'CONVERSATION_FULL', '会话已达到消息数量上限。');
      await client.query(
        "INSERT INTO app.messages (id, conversation_id, role, content, sequence, created_at, run_id, sources) VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7::jsonb)",
        [
          randomUUID(),
          conversationId,
          answer.answer,
          sequence,
          now,
          id,
          JSON.stringify(answer.sources),
        ],
      );
      await client.query(
        'UPDATE app.conversations SET next_sequence = next_sequence + 1, message_count = message_count + 1, updated_at = GREATEST(updated_at, $2) WHERE id = $1',
        [conversationId, now],
      );
    }
  }
  async function savedAnswer(
    client: PoolClient,
    id: string,
    conversationId: string,
    answer: z.infer<typeof answerSchema>,
    now: Date,
    failure?: TaskFailure | null,
  ) {
    await saveAnswerMessage(client, id, conversationId, answer, now, failure !== undefined);
    if (failure) {
      await client.query(
        "UPDATE app.workflow_runs SET status='failed',error_code=$2,error_message=$3, pending_resume=CASE WHEN $2='FORM_RECOVERY_PAUSED' THEN pending_resume END, lease_token=NULL, lease_until=NULL WHERE id=$1",
        [id, failure.code, failure.message],
      );
    } else
      await client.query(
        "UPDATE app.workflow_runs SET status = 'completed', pending_resume = NULL, lease_token = NULL, lease_until = NULL WHERE id = $1",
        [id],
      );
    // Persist delivery with the final message; recovery never replays uncommitted text.
    const type =
      answer.feedback === 'no_evidence'
        ? 'answer.no_evidence'
        : answer.feedback === 'feedback'
          ? 'answer.feedback'
          : 'answer.delta';
    await event(client, id, { type, message: answer.answer, taskId: null }, now);
    for (const source of answer.sources) {
      await event(client, id, { type: 'source', message: source.title, taskId: null }, now);
    }
    await event(
      client,
      id,
      {
        type: failure ? 'run.failed' : 'run.completed',
        message: failure?.message ?? '回答已保存。',
        taskId: null,
      },
      now,
    );
  }
  const tasks = createTaskRepository({
    transaction,
    finalize: savedAnswer,
    savePending: saveAnswerMessage,
  });
  async function failed(
    client: PoolClient,
    id: string,
    code: string,
    message: string,
    now: Date,
    resumeConversationId?: string,
    recoverDraft = false,
  ) {
    if (resumeConversationId) {
      // The form write owns the same run lock. If its receipt committed before a
      // checkpoint or response error, the durable business outcome is already known.
      const receipt = await client.query<{ reference: string }>(
        'SELECT c.reference FROM app.consultations c JOIN app.form_drafts d ON d.id = c.draft_id WHERE d.run_id = $1',
        [id],
      );
      if (receipt.rows[0]) {
        await savedAnswer(
          client,
          id,
          resumeConversationId,
          {
            answer: `本地演示咨询预约已保存，回执编号：${receipt.rows[0].reference}。`,
            sources: [],
          },
          now,
        );
        return;
      }
    }
    // Only the graph can discover whether its last native interrupt was consumed.
    // Keep the accepted command and checkpoint intact until an explicit retry.
    if (recoverDraft || code === timeoutCode) {
      const parked = await client.query(
        `UPDATE app.workflow_runs SET status = 'failed', error_code = 'FORM_RECOVERY_PAUSED',
           error_message = $2, lease_token = NULL, lease_until = NULL, updated_at = GREATEST(updated_at, $3)
         WHERE id = $1 AND execution_mode = 'standard' AND EXISTS (
           SELECT 1 FROM app.form_drafts WHERE run_id = $1 AND status IN ('collecting', 'ready')
         ) RETURNING id`,
        [id, '预约处理暂时中断，草稿已保留，可以重试原操作或取消草稿。', now],
      );
      if (parked.rowCount) {
        await event(
          client,
          id,
          { type: 'run.failed', message: '预约处理暂时中断，草稿已保留。', taskId: null },
          now,
        );
        return;
      }
    }
    await client.query(
      "UPDATE app.workflow_runs SET status = 'failed', error_code = $2, error_message = $3, lease_token = NULL, lease_until = NULL, updated_at = GREATEST(updated_at, $4) WHERE id = $1",
      [id, code, message, now],
    );
    await client.query(
      "UPDATE app.form_drafts SET status = 'cancelled', updated_at = $2 WHERE run_id = $1 AND status IN ('collecting', 'ready')",
      [id, now],
    );
    await event(client, id, { type: 'run.failed', message, taskId: null }, now);
  }
  function retryRun(
    digest: string,
    id: string,
    requestId: string,
    now: Date,
    expectedSequence?: number,
    taskId?: string,
  ) {
    return transaction(async (client) => {
      const current = await owned(client, digest, id, now, true);
      const form = expectedSequence !== undefined;
      const scope = form ? 'form.retry' : 'chat.retry';
      const requestHash = form ? String(expectedSequence) : taskId ? 'task:' + taskId : requestId;
      const seen = await client.query<{ requestHash: string }>(
        'SELECT request_hash AS "requestHash" FROM app.idempotency_requests WHERE visitor_id = $1 AND run_id = $2 AND scope = $4 AND request_id = $3',
        [current.visitor, id, requestId, scope],
      );
      if (seen.rows[0]) {
        if (form && seen.rows[0].requestHash !== requestHash)
          throw new ConversationError(409, 'FORM_RETRY_CONFLICT', '这次重试已用于另一版预约状态。');
        if (!form && seen.rows[0].requestHash && seen.rows[0].requestHash !== requestHash)
          throw new ConversationError(409, 'QUESTION_RETRY_CONFLICT', '这次重试已用于另一项问题。');
        return run(current);
      }
      if (form && (!current.retryableForm || current.lastEventSequence !== expectedSequence))
        throw new ConversationError(
          409,
          'FORM_RETRY_CONFLICT',
          '预约状态已变化，请刷新后核对草稿。',
        );
      if (taskId && !current.retryableTasks?.some((t) => t.taskId === taskId))
        throw new ConversationError(409, 'QUESTION_NOT_RETRYABLE', '这项回答当前无法重试。');
      if (!form && !current.retryableQuestion)
        throw new ConversationError(409, 'QUESTION_NOT_RETRYABLE', '这项回答当前无法重试。');
      await client.query('SELECT id FROM app.conversations WHERE id = $1 FOR UPDATE', [
        current.conversationId,
      ]);
      const active = await client.query(
        "SELECT id FROM app.workflow_runs WHERE conversation_id = $1 AND status IN ('queued', 'running')",
        [current.conversationId],
      );
      if (active.rows[0])
        throw new ConversationError(409, 'RUN_ACTIVE', '当前会话还有任务正在处理，请稍后重试。');
      const responseDeadlineAt = responseDeadline(now);
      const scheduled = await tasks.retryTasks(client, id, responseDeadlineAt, taskId, form);
      if (scheduled === false)
        throw new ConversationError(409, 'TASK_RETRY_CONFLICT', '任务状态已变化，请刷新后重试。');
      if (scheduled) {
        if (!form) {
          // Recheck the quota under the row lock using a fresh READ COMMITTED snapshot.
          // Idempotent replays have already returned without consuming a new operation.
          const quota = await client.query(
            `SELECT 1 FROM app.workflow_runs r WHERE r.id=$1 AND ${readRetryAvailable()}`,
            [id],
          );
          if (!quota.rowCount)
            throw new ConversationError(
              409,
              'QUESTION_RETRY_LIMIT',
              '这项回答的重试次数已达到上限。',
            );
        }
        // A read retry while its sibling waits for the user must not claim the form slot.
        await client.query(
          "UPDATE app.workflow_runs SET status=CASE WHEN status='waiting_input' AND interrupt_id IS NOT NULL THEN status ELSE 'running' END, checkpoint_id=$3, error_code=NULL,error_message=NULL,updated_at=GREATEST(updated_at,$2), response_deadline_at=CASE WHEN status='waiting_input' AND interrupt_id IS NOT NULL THEN NULL ELSE $4::timestamptz END WHERE id=$1",
          [id, now, randomUUID(), responseDeadlineAt],
        );
        await event(
          client,
          id,
          { type: 'run.started', taskId: null, message: '正在重试未完成的任务。' },
          now,
        );
        await tasks.refreshTaskProgress(client, id, now);
      } else if (form) {
        await client.query(
          "UPDATE app.workflow_runs SET status = 'queued', attempts = 0, error_code = NULL, error_message = NULL, updated_at = GREATEST(updated_at, $2), response_deadline_at = $3 WHERE id = $1",
          [id, now, responseDeadlineAt],
        );
      } else
        await client.query(
          "UPDATE app.workflow_runs SET status = 'queued', attempts = 0, checkpoint_id = $3, error_code = NULL, error_message = NULL, updated_at = GREATEST(updated_at, $2), response_deadline_at = $4 WHERE id = $1",
          [id, now, randomUUID(), responseDeadlineAt],
        );
      await client.query(
        "INSERT INTO app.idempotency_requests (id, visitor_id, run_id, scope, request_id, request_hash, result, created_at) VALUES ($1, $2, $3, $6, $4, $7, '{}'::jsonb, $5)",
        [randomUUID(), current.visitor, id, requestId, now, scope, requestHash],
      );
      if (scheduled)
        return run(
          (
            await client.query<RunRow>(
              `SELECT ${columns()} FROM app.workflow_runs r WHERE r.id=$1`,
              [id],
            )
          ).rows[0]!,
        );
      return run({
        ...current,
        status: 'queued',
        errorCode: null,
        errorMessage: null,
        retryableQuestion: false,
        retryableForm: false,
        updatedAt: now > current.updatedAt ? now : current.updatedAt,
        responseDeadlineAt,
      });
    });
  }
  async function listOwnedRuns(
    client: PoolClient,
    digest: string,
    conversationId: string,
    now: Date,
  ) {
    const visitor = await owner(client, digest, now);
    const conversation = await client.query(
      'SELECT id FROM app.conversations WHERE id = $1 AND visitor_id = $2',
      [conversationId, visitor],
    );
    if (!conversation.rows[0]) throw missing();
    const result = await client.query<RunRow>(
      `SELECT ${columns()} FROM app.workflow_runs r WHERE r.conversation_id = $1 ORDER BY (r.status IN ('queued', 'running')) DESC, (r.status = 'waiting_input') DESC, "retryableForm" DESC, r.created_at DESC, r.id DESC LIMIT 20`,
      [conversationId],
    );
    return result.rows.map(run);
  }
  return {
    dispatchTasks: tasks.dispatchTasks,
    clarifications(digest, conversationId, now) {
      return transaction(async (client) => {
        const visitor = await owner(client, digest, now);
        if (
          !(
            await client.query('SELECT 1 FROM app.conversations WHERE id=$1 AND visitor_id=$2', [
              conversationId,
              visitor,
            ])
          ).rowCount
        )
          throw missing();
        return pendingChoices(client, conversationId, now);
      });
    },
    choose(digest, conversationId, request, now) {
      return transaction(async (client) => {
        const id = request.runId;
        const current = await owned(client, digest, id, now, true);
        if (current.conversationId !== conversationId) throw missing();
        if (
          !['completed', 'waiting_input', 'failed'].includes(current.status) ||
          current.retryableForm
        )
          staleChoice();
        await client.query('SELECT id FROM app.conversations WHERE id=$1 FOR UPDATE', [
          conversationId,
        ]);
        if (
          (
            await client.query(
              "SELECT 1 FROM app.workflow_runs WHERE conversation_id=$1 AND status IN ('queued','running')",
              [conversationId],
            )
          ).rowCount
        )
          throw new ConversationError(409, 'RUN_ACTIVE', '当前会话还有任务正在处理，请稍后重试。');
        const deadline = responseDeadline(now);
        await applyChoice(client, request, now, deadline);
        await client.query(
          `UPDATE app.workflow_runs SET status=CASE WHEN status='waiting_input' AND interrupt_id IS NOT NULL THEN status ELSE 'running' END,
            error_code=NULL,error_message=NULL,updated_at=GREATEST(updated_at,$2),
            response_deadline_at=CASE WHEN status='waiting_input' AND interrupt_id IS NOT NULL THEN NULL ELSE $3::timestamptz END WHERE id=$1`,
          [id, now, deadline],
        );
        await event(
          client,
          id,
          { type: 'run.started', taskId: null, message: '已收到选择，正在继续原查询。' },
          now,
        );
        await tasks.refreshTaskProgress(client, id, now);
        return { runId: id };
      });
    },
    // Reservations share the parent lock used by dispatch, cancellation and
    // lease takeover. These counters survive explicit retries of a question.
    async reserveCall(id, taskId, token, kind, now) {
      return transaction(async (client) => {
        const column = kind === 'model' ? 'runtime_model_calls' : 'runtime_tool_calls';
        const limit = kind === 'model' ? 16 : 24;
        const run = await client.query(
          "SELECT id FROM app.workflow_runs WHERE id=$1 AND status IN ('queued','running','waiting_input') FOR UPDATE",
          [id],
        );
        if (!run.rowCount) return false;
        const result = await client.query(
          `UPDATE app.workflow_runs r SET ${column}=${column}+1 WHERE r.id=$1 AND ${column}<$5 AND (
            ($2::text IS NULL AND r.status='running' AND r.lease_token=$3 AND r.lease_until>$4
              AND (r.response_deadline_at IS NULL OR r.response_deadline_at>$4))
            OR EXISTS(SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id AND t.task_id=$2
              AND t.status='running' AND t.lease_token=$3 AND t.lease_until>$4
              AND (t.response_deadline_at IS NULL OR t.response_deadline_at>$4)))`,
          [id, taskId, token, now, limit],
        );
        return result.rowCount === 1;
      });
    },
    claimTask: tasks.claimTask,
    requestDependency: tasks.requestDependency,
    requestScope: tasks.requestScope,
    heartbeatTask: tasks.heartbeatTask,
    completeTask: tasks.completeTask,
    failTask: tasks.failTask,
    detail(digest, id, now) {
      return transaction(async (client) => run(await owned(client, digest, id, now)), true);
    },
    list(digest, conversationId, now) {
      return transaction((client) => listOwnedRuns(client, digest, conversationId, now), true);
    },
    snapshot(digest, conversationId, now) {
      return transaction(async (client) => {
        const data = await listOwnedRuns(client, digest, conversationId, now);
        const cursor = await client.query<{ last_seq: number }>(
          'SELECT last_seq FROM app.conversation_event_cursors WHERE conversation_id=$1',
          [conversationId],
        );
        // A retried run may contain an earlier attempt's preview. Only replay a
        // preview after the latest run.started, never an answer from a prior attempt.
        const previewRuns = data.filter(
          (r) =>
            r.status === 'running' ||
            r.status === 'waiting_input' ||
            (r.status === 'queued' && r.interruptId !== null) ||
            r.errorCode === 'RUN_TIMEOUT',
        );
        const rows = previewRuns.length
          ? (
              await client.query<{
                id: string;
                runId: string;
                seq: number;
                type: string;
                message: string | null;
                taskId: string | null;
                createdAt: Date;
              }>(
                `SELECT DISTINCT ON (e.run_id) e.id, e.run_id AS "runId", e.seq, e.type, e.message,
              e.task_id AS "taskId", e.created_at AS "createdAt"
            FROM app.run_events e WHERE e.run_id = ANY($1::uuid[]) AND e.type IN ('answer.preview','answer.preview.feedback','answer.preview.no_evidence')
              AND NOT EXISTS (SELECT 1 FROM app.run_events later WHERE later.run_id=e.run_id
                AND later.seq>e.seq AND later.type='run.started')
            ORDER BY e.run_id, e.seq DESC`,
                [previewRuns.map((r) => r.id)],
              )
            ).rows
          : [];
        return {
          data,
          eventCursor: cursor.rows[0]!.last_seq,
          previews: rows.map((row) =>
            runEventSchema.parse({ ...row, createdAt: row.createdAt.toISOString() }),
          ),
        };
      }, true);
    },
    events(digest, id, after, now) {
      return transaction(async (client) => {
        const current = await owned(client, digest, id, now);
        if (!Number.isInteger(after) || after < 0 || after > current.lastEventSequence)
          throw new ConversationError(
            400,
            'INVALID_EVENT_CURSOR',
            '事件游标无效，请重新读取运行状态。',
          );
        const events = await client.query<{
          id: string;
          runId: string;
          seq: number;
          type: string;
          message: string | null;
          taskId: string | null;
          createdAt: Date;
        }>(
          'SELECT id, run_id AS "runId", seq, type, message, task_id AS "taskId", created_at AS "createdAt" FROM app.run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT 100',
          [id, after],
        );
        return {
          data: events.rows.map((row) =>
            runEventSchema.parse({ ...row, createdAt: row.createdAt.toISOString() }),
          ),
          run: run(current),
        };
      }, true);
    },
    cancel(digest, id, now, expectedFormSequence) {
      return transaction(async (client) => {
        const current = await owned(client, digest, id, now, true);
        if (
          (expectedFormSequence !== undefined || current.retryableForm) &&
          current.status !== 'cancelled' &&
          (!current.retryableForm || current.lastEventSequence !== expectedFormSequence)
        )
          throw new ConversationError(
            409,
            'FORM_RETRY_CONFLICT',
            '预约状态已变化，请刷新后核对草稿。',
          );
        if (
          !current.retryableForm &&
          !['queued', 'running', 'waiting_input'].includes(current.status)
        )
          return run(current);
        const submitted = await client.query(
          'SELECT c.id FROM app.consultations c JOIN app.form_drafts d ON d.id = c.draft_id WHERE d.run_id = $1',
          [id],
        );
        if (submitted.rows[0])
          throw new ConversationError(
            409,
            'ALREADY_SUBMITTED',
            '咨询已提交，取消任务不能撤回已保存的预约。',
          );
        await client.query(
          "UPDATE app.workflow_runs SET status = 'cancelled', error_code = NULL, error_message = NULL, pending_resume = NULL, lease_token = NULL, lease_until = NULL WHERE id = $1",
          [id],
        );
        await client.query(
          "UPDATE app.form_drafts SET status = 'cancelled', updated_at = $2 WHERE run_id = $1 AND status IN ('collecting', 'ready')",
          [id, now],
        );
        await client.query(
          "UPDATE app.workflow_tasks SET status='cancelled',lease_token=NULL,lease_until=NULL WHERE run_id=$1 AND status IN ('queued','running','waiting_input')",
          [id],
        );
        const delivered = await completedTaskAnswer(client, id);
        if (delivered)
          await saveAnswerMessage(client, id, current.conversationId, delivered, now, true);
        await event(
          client,
          id,
          { type: 'run.cancelled', message: '任务已取消。', taskId: null },
          now,
        );
        const result = await client.query<RunRow>(
          `SELECT ${columns()} FROM app.workflow_runs r WHERE r.id = $1`,
          [id],
        );
        return run(result.rows[0]!);
      });
    },
    retryQuestion: (digest, id, requestId, now, taskId) =>
      retryRun(digest, id, requestId, now, undefined, taskId),
    retryForm: (digest, id, requestId, now, expectedSequence) =>
      retryRun(digest, id, requestId, now, expectedSequence),
    expireResponses(now) {
      return transaction(async (client) => {
        // An accepted form resume can have dispatched an idempotent write before the
        // next checkpoint. Leave it to the leased worker or checkpoint recovery.
        const expired = await client.query<{ id: string }>(
          `SELECT id FROM app.workflow_runs
           WHERE (status IN ('queued', 'running') AND pending_resume IS NULL
             AND response_deadline_at <= $1)
             OR (status IN ('queued','running','waiting_input') AND EXISTS (
               SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=workflow_runs.id
                 AND t.status IN ('queued','running') AND t.response_deadline_at <= $1
                 AND NOT (t.plan->>'type'='consultation' AND workflow_runs.pending_resume IS NOT NULL)))
             OR (status IN ('queued','running','waiting_input') AND EXISTS (
               SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=workflow_runs.id AND t.status='waiting_input'
                AND t.clarification IS NOT NULL AND (t.clarification->>'expiresAt')::timestamptz <= $1))
           ORDER BY response_deadline_at, id FOR UPDATE SKIP LOCKED LIMIT 10`,
          [now],
        );
        for (const row of expired.rows)
          if (!(await tasks.expireTasks(client, row.id, now)))
            await failed(client, row.id, timeoutCode, timeoutMessage, now);
      });
    },
    claim(now, leaseSeconds) {
      return transaction(async (client) => {
        // Bound the scan per tick; invalid/poisoned runs cannot block later work forever.
        for (let scanned = 0; scanned < 10; scanned++) {
          const result = await client.query<{
            id: string;
            conversationId: string;
            input: string;
            history: unknown;
            attempts: number;
            graphVersion: string;
            executionMode: 'standard' | 'read_only';
            checkpointId: string | null;
            chatFollowUp: boolean;
            pendingResume: unknown;
            responseDeadlineAt: Date | null;
          }>(
            `SELECT id, conversation_id AS "conversationId", input, history, attempts,
                    graph_version AS "graphVersion", execution_mode AS "executionMode",
                    checkpoint_id AS "checkpointId", pending_resume AS "pendingResume",
                    response_deadline_at AS "responseDeadlineAt",
                    EXISTS (SELECT 1 FROM app.messages m WHERE m.id = user_message_id AND m.chat_follow_up IS NOT NULL) AS "chatFollowUp"
             FROM app.workflow_runs WHERE (status = 'queued' OR (status = 'running' AND lease_until <= $1)) AND NOT EXISTS (SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=workflow_runs.id)
             ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1`,
            [now],
          );
          const row = result.rows[0];
          if (!row) return null;
          const resumeConversationId = row.pendingResume == null ? undefined : row.conversationId;
          if (
            row.pendingResume == null &&
            row.responseDeadlineAt &&
            row.responseDeadlineAt <= now
          ) {
            await failed(client, row.id, timeoutCode, timeoutMessage, now);
            continue;
          }
          if (row.attempts >= 3 || row.graphVersion !== 'agent-v2') {
            await failed(
              client,
              row.id,
              row.attempts >= 3 ? 'RECOVERY_EXHAUSTED' : 'GRAPH_VERSION_UNSUPPORTED',
              '任务无法继续恢复，请重新发送问题。',
              now,
              resumeConversationId,
              row.graphVersion === 'agent-v2' &&
                row.executionMode === 'standard' &&
                (row.pendingResume == null ||
                  resumeFormSchema.safeParse(row.pendingResume).success),
            );
            continue;
          }
          const history = historySchema.safeParse(row.history);
          if (
            !history.success ||
            row.input.length > 4000 ||
            history.data.reduce((length, turn) => length + turn.content.length, 0) > 20000
          ) {
            await failed(
              client,
              row.id,
              'INVALID_RUN_INPUT',
              '任务输入不可用，请重新发送问题。',
              now,
              resumeConversationId,
            );
            continue;
          }
          const resume =
            row.pendingResume == null ? null : resumeFormSchema.safeParse(row.pendingResume);
          if (resume && (!resume.success || row.executionMode !== 'standard')) {
            await failed(
              client,
              row.id,
              'INVALID_RESUME',
              '恢复请求与当前表单不匹配，请刷新后核对。',
              now,
              resumeConversationId,
            );
            continue;
          }
          const token = randomUUID();
          const until = new Date(now.getTime() + leaseSeconds * 1000);
          await client.query(
            "UPDATE app.workflow_runs SET status = 'running', lease_token = $2, lease_until = $3, attempts = attempts + 1, updated_at = GREATEST(updated_at, $4) WHERE id = $1",
            [row.id, token, until, now],
          );
          await event(
            client,
            row.id,
            {
              type: 'run.started',
              message: row.attempts ? '正在恢复任务。' : '开始处理问题。',
              taskId: null,
            },
            now,
          );
          const reference = resume
            ? undefined
            : await previousSelection(client, row.conversationId, row.id, row.input, now);
          return {
            ...(reference && { reference }),
            runId: row.id,
            conversationId: row.conversationId,
            input: row.input,
            history: history.data,
            leaseToken: token,
            attempt: row.attempts + 1,
            graphVersion: 'agent-v2',
            executionMode: row.executionMode,
            ...(row.checkpointId ? { checkpointId: row.checkpointId } : {}),
            ...(row.chatFollowUp ? { chatFollowUp: true } : {}),
            ...(row.responseDeadlineAt ? { responseDeadlineAt: row.responseDeadlineAt } : {}),
            resume: resume?.data ?? null,
          };
        }
        return null;
      });
    },
    heartbeat(id, token, now, leaseSeconds) {
      return transaction(async (client) => {
        if (!(await leased(client, id, token, now, true))) return false;
        await client.query('UPDATE app.workflow_runs SET lease_until = $2 WHERE id = $1', [
          id,
          new Date(now.getTime() + leaseSeconds * 1000),
        ]);
        return true;
      });
    },
    append(id, token, data, now) {
      return transaction(async (client) => {
        if (!(await leased(client, id, token, now, true))) return false;
        await event(client, id, data, now);
        return true;
      });
    },
    complete(id, token, answer, now) {
      const parsed = answerSchema.parse(answer);
      return transaction(async (client) => {
        const current = await leased(client, id, token, now, true);
        if (!current) return false;
        await savedAnswer(
          client,
          id,
          current.conversationId,
          (await currentEvidence(client, parsed))
            ? parsed
            : {
                answer: '相关资料已更新，请重新查询。',
                sources: [],
                feedback: 'feedback',
              },
          now,
        );
        return true;
      });
    },
    fail(id, token, code, message, now) {
      return transaction(async (client) => {
        const current = await leased(client, id, token, now);
        if (!current) return false;
        await failed(
          client,
          id,
          code.slice(0, 100),
          message.slice(0, 1000),
          now,
          current.resumePending ? current.conversationId : undefined,
        );
        return true;
      });
    },
    close: () => pool.close(),
  };
}
