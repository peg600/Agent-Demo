import { readModelHistory } from './model-history.js';
import { publishTaskProgress } from './workflow-task-repository.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  answerSourceSchema,
  consultationFieldsSchema,
  consultationPatchSchema,
  consultationReceiptSchema,
  formDraftSchema,
  resumeFormSchema,
  workflowRunSchema,
  type ConsultationFields,
  type FormDraft,
  type ResumeFormInput,
  type AnswerSource,
} from '@gard/contracts';
import { responseDeadline, type FormRepository } from '../agent/ports.js';
import { createLazyPool } from '../db/pool.js';
import { ConversationError, unauthenticated } from './conversation-repository.js';
import {
  findInvalidFormField,
  formValidationMessages,
  validAuction,
  validContact,
} from './form-validation.js';

export { validContact } from './form-validation.js';

type Run = {
  taskId?: string | null;
  id: string;
  conversationId: string;
  visitorId: string;
  status: string;
  interruptId: string | null;
  pendingResume: unknown;
  resumeCount: number;
  responseDeadlineAt: Date | null;
};
type DraftRow = {
  id: string;
  runId: string;
  conversationId: string;
  fields: unknown;
  version: number;
  confirmedVersion: number | null;
  status: FormDraft['status'];
  updatedAt: Date;
};
const draftColumns =
  'id, run_id AS "runId", conversation_id AS "conversationId", fields, version, confirmed_version AS "confirmedVersion", status, updated_at AS "updatedAt"';
const runColumns =
  'r.id, r.conversation_id AS "conversationId", c.visitor_id AS "visitorId", r.status, r.interrupt_id AS "interruptId", r.pending_resume AS "pendingResume", r.resume_count AS "resumeCount", r.response_deadline_at AS "responseDeadlineAt"';
const fail = (code: string, message: string, status = 409) =>
  new ConversationError(status, code, message);
const invalid = (code: keyof typeof formValidationMessages) =>
  fail(code, formValidationMessages[code], 422);
const emptyFields: ConsultationFields = {
  name: null,
  contact: null,
  auctionSessionId: null,
  question: null,
  consent: null,
};
function missing(fields: ConsultationFields): FormDraft['missing'] {
  return (Object.keys(fields) as (keyof ConsultationFields)[]).filter((key) =>
    key === 'consent' ? fields.consent !== true : !fields[key],
  );
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

export function createFormRepository(pool = createLazyPool()): FormRepository {
  async function transaction<T>(
    work: (client: PoolClient) => Promise<T>,
    readonly = false,
  ): Promise<T> {
    const client = await pool.get().connect();
    try {
      await client.query(readonly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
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
  async function owned(
    client: PoolClient,
    digest: string,
    id: string,
    now: Date,
    lock = false,
  ): Promise<Run> {
    const auth = await client.query<{ id: string }>(
      'SELECT visitor_id AS id FROM app.visitor_sessions WHERE token_digest = $1 AND expires_at > $2',
      [digest, now],
    );
    if (!auth.rows[0]) throw unauthenticated();
    const found = await client.query<Run>(
      `SELECT ${runColumns} FROM app.workflow_runs r JOIN app.conversations c ON c.id = r.conversation_id WHERE r.id = $1 AND c.visitor_id = $2${lock ? ' FOR UPDATE OF r' : ''}`,
      [id, auth.rows[0].id],
    );
    if (!found.rows[0]) throw fail('RUN_NOT_FOUND', '未找到该运行。', 404);
    return found.rows[0];
  }
  async function leased(client: PoolClient, id: string, token: string, now: Date): Promise<Run> {
    // Re-read the task token after obtaining the scheduler's parent lock. A
    // statement that waited for this lock can have an older view of the child.
    await client.query('SELECT id FROM app.workflow_runs WHERE id = $1 FOR UPDATE', [id]);
    const found = await client.query<Run>(
      `SELECT ${runColumns}, t.task_id AS "taskId" FROM app.workflow_runs r JOIN app.conversations c ON c.id = r.conversation_id
       LEFT JOIN app.workflow_tasks t ON t.run_id = r.id AND t.lease_token = $2
         AND t.status = 'running' AND t.plan->>'type' = 'consultation' AND t.lease_until > $3
         AND (t.response_deadline_at IS NULL OR t.response_deadline_at > $3 OR r.pending_resume IS NOT NULL)
       WHERE r.id = $1 AND r.status = 'running'
         AND ((r.lease_token = $2 AND r.lease_until > $3) OR t.task_id IS NOT NULL)
         AND r.execution_mode = 'standard'
         AND (r.response_deadline_at IS NULL OR r.response_deadline_at > $3 OR r.pending_resume IS NOT NULL)
       FOR UPDATE OF r`,
      [id, token, now],
    );
    if (!found.rows[0]) throw fail('RUN_LEASE_LOST', '任务执行权已失效。');
    return found.rows[0];
  }
  async function lockConversation(client: PoolClient, id: string) {
    const result = await client.query<{ sequence: number }>(
      'SELECT next_sequence AS sequence FROM app.conversations WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!result.rows[0]) throw fail('RUN_NOT_FOUND', '未找到该运行。', 404);
    return result.rows[0].sequence;
  }
  async function draftRow(client: PoolClient, runId: string, lock = false) {
    const result = await client.query<DraftRow>(
      `SELECT ${draftColumns} FROM app.form_drafts WHERE run_id = $1${lock ? ' FOR UPDATE' : ''}`,
      [runId],
    );
    return result.rows[0];
  }
  async function receipt(client: PoolClient, draftId: string) {
    const result = await client.query<{
      id: string;
      draftId: string;
      reference: string;
      submittedAt: Date;
    }>(
      'SELECT id, draft_id AS "draftId", reference, submitted_at AS "submittedAt" FROM app.consultations WHERE draft_id = $1',
      [draftId],
    );
    const row = result.rows[0];
    return row
      ? consultationReceiptSchema.parse({
          ...row,
          submittedAt: row.submittedAt.toISOString(),
          isDemo: true,
        })
      : null;
  }
  async function draft(client: PoolClient, row: DraftRow): Promise<FormDraft> {
    const fields = consultationFieldsSchema.parse(row.fields);
    return formDraftSchema.parse({
      ...row,
      fields,
      missing: missing(fields),
      receipt: await receipt(client, row.id),
      updatedAt: row.updatedAt.toISOString(),
    });
  }
  async function requireDraft(client: PoolClient, runId: string, lock = false) {
    const row = await draftRow(client, runId, lock);
    if (!row) throw fail('FORM_NOT_FOUND', '该任务尚未创建表单。', 404);
    return row;
  }
  async function validate(client: PoolClient, fields: ConsultationFields) {
    const error = await findInvalidFormField(client, fields);
    if (error) throw invalid(error);
  }
  async function validateSubmission(client: PoolClient, row: DraftRow) {
    const fields = consultationFieldsSchema.parse(row.fields);
    if (fields.consent !== true) throw invalid('FORM_CONSENT_REQUIRED');
    if (!fields.contact) throw invalid('FORM_INVALID_CONTACT');
    if (!fields.auctionSessionId) throw invalid('FORM_INVALID_AUCTION');
    if (row.status !== 'ready' || missing(fields).length) throw invalid('FORM_VALIDATION');
    await validate(client, fields);
    return fields;
  }
  async function oldOperation(
    client: PoolClient,
    run: Run,
    scope: string,
    requestId: string,
    requestHash: string,
  ) {
    const result = await client.query<{ requestHash: string; result: unknown }>(
      'SELECT request_hash AS "requestHash", result FROM app.idempotency_requests WHERE visitor_id = $1 AND run_id = $2 AND scope = $3 AND request_id = $4',
      [run.visitorId, run.id, scope, requestId],
    );
    const row = result.rows[0];
    if (row && row.requestHash !== requestHash)
      throw fail('IDEMPOTENCY_CONFLICT', '请求标识已用于不同内容。');
    return row;
  }
  async function saveOperation(
    client: PoolClient,
    run: Run,
    scope: string,
    requestId: string,
    requestHash: string,
    result: unknown,
    now: Date,
  ) {
    await client.query(
      'INSERT INTO app.idempotency_requests (id, visitor_id, run_id, scope, request_id, request_hash, result, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)',
      [
        randomUUID(),
        run.visitorId,
        run.id,
        scope,
        requestId,
        requestHash,
        JSON.stringify(result),
        now,
      ],
    );
  }
  async function event(client: PoolClient, id: string, type: string, message: string, now: Date) {
    const result = await client.query<{ seq: number }>(
      'UPDATE app.workflow_runs SET next_event_sequence = next_event_sequence + 1, updated_at = GREATEST(updated_at, $2) WHERE id = $1 RETURNING next_event_sequence - 1 AS seq',
      [id, now],
    );
    await client.query(
      'INSERT INTO app.run_events (id, run_id, seq, type, message, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [randomUUID(), id, result.rows[0]!.seq, type, message, now],
    );
  }
  async function message(
    client: PoolClient,
    run: Run,
    role: 'user' | 'assistant',
    content: string,
    outputKey: string,
    clientId: string | null,
    now: Date,
    sources: AnswerSource[] = [],
  ) {
    const sequence = await lockConversation(client, run.conversationId);
    if (sequence >= 2147483647) throw fail('CONVERSATION_FULL', '会话已达到消息数量上限。');
    if (clientId) {
      const collision = await client.query(
        'SELECT id FROM app.messages WHERE conversation_id = $1 AND client_message_id = $2',
        [run.conversationId, clientId],
      );
      if (collision.rows[0]) throw fail('IDEMPOTENCY_CONFLICT', '请求标识已用于另一条消息。');
    }
    await client.query(
      'INSERT INTO app.messages (id, conversation_id, client_message_id, role, content, sequence, created_at, run_id, output_key, sources) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)',
      [
        randomUUID(),
        run.conversationId,
        clientId,
        role,
        content,
        sequence,
        now,
        run.id,
        outputKey,
        JSON.stringify(sources),
      ],
    );
    await client.query(
      'UPDATE app.conversations SET next_sequence = next_sequence + 1, message_count = message_count + 1, updated_at = GREATEST(updated_at, $2) WHERE id = $1',
      [run.conversationId, now],
    );
  }
  async function status(client: PoolClient, id: string) {
    const result = await client.query(
      'SELECT id, conversation_id AS "conversationId", user_message_id AS "userMessageId", status, created_at AS "createdAt", updated_at AS "updatedAt", response_deadline_at AS "responseDeadlineAt", error_code AS "errorCode", error_message AS "errorMessage", next_event_sequence - 1 AS "lastEventSequence", interrupt_id AS "interruptId", (SELECT d.id FROM app.form_drafts d WHERE d.run_id = app.workflow_runs.id) AS "formDraftId" FROM app.workflow_runs WHERE id = $1',
      [id],
    );
    const row = result.rows[0]!;
    return workflowRunSchema.parse({
      ...row,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      responseDeadlineAt: row.responseDeadlineAt?.toISOString() ?? null,
    });
  }
  function pending(
    run: Run,
    requestId: string,
    action: 'update' | 'confirm',
    version: number,
  ): ResumeFormInput {
    const input = resumeFormSchema.safeParse(run.pendingResume);
    if (
      !input.success ||
      input.data.requestId !== requestId ||
      input.data.action !== action ||
      input.data.expectedVersion !== version
    )
      throw fail('FORM_RESUME_MISMATCH', '续填请求与当前任务不匹配。');
    return input.data;
  }
  return {
    runtime(runId, token, clock) {
      return {
        ensure(candidate) {
          return transaction(async (client) => {
            const now = clock();
            const run = await leased(client, runId, token, now);
            await lockConversation(client, run.conversationId);
            const existing = await draftRow(client, runId, true);
            if (existing) return draft(client, existing);
            const other = await client.query(
              "SELECT id FROM app.form_drafts WHERE conversation_id = $1 AND status IN ('collecting', 'ready')",
              [run.conversationId],
            );
            if (other.rows[0])
              throw fail('FORM_ALREADY_OPEN', '该会话已有待完成表单，请继续原表单或先取消。');
            const fields = consultationFieldsSchema.parse({
              ...emptyFields,
              ...consultationPatchSchema.parse(candidate),
              consent: null,
            });
            if (fields.contact && !validContact(fields.contact)) fields.contact = null;
            if (fields.auctionSessionId && !(await validAuction(client, fields.auctionSessionId)))
              fields.auctionSessionId = null;
            const result = await client.query<DraftRow>(
              `INSERT INTO app.form_drafts (id, run_id, conversation_id, fields, status, updated_at) VALUES ($1, $2, $3, $4::jsonb, 'collecting', $5) RETURNING ${draftColumns}`,
              [randomUUID(), run.id, run.conversationId, JSON.stringify(fields), now],
            );
            return draft(client, result.rows[0]!);
          });
        },
        read() {
          return transaction(async (client) => {
            await leased(client, runId, token, clock());
            return draft(client, await requireDraft(client, runId));
          });
        },
        update(requestId, expectedVersion, candidate) {
          const patch = consultationPatchSchema.parse(candidate);
          const requestHash = hash({ expectedVersion, fields: patch });
          return transaction(async (client) => {
            const now = clock();
            const run = await leased(client, runId, token, now);
            await lockConversation(client, run.conversationId);
            const old = await oldOperation(client, run, 'form.update', requestId, requestHash);
            if (old) return formDraftSchema.parse(old.result);
            const input = pending(run, requestId, 'update', expectedVersion);
            if (
              input.action !== 'update' ||
              (patch.consent !== undefined && patch.consent !== input.fields?.consent)
            )
              throw fail('FORM_RESUME_MISMATCH', '联系同意必须由用户明确选择。');
            const row = await requireDraft(client, runId, true);
            if (row.version !== expectedVersion)
              throw fail('FORM_VERSION_CONFLICT', '表单已更新，请重新核对最新版本。');
            if (!['collecting', 'ready'].includes(row.status))
              throw fail('FORM_CLOSED', '表单已结束，不能再修改。');
            const fields = consultationFieldsSchema.parse({
              ...consultationFieldsSchema.parse(row.fields),
              ...patch,
            });
            await validate(client, fields);
            const changed = canonical(fields) !== canonical(row.fields);
            const updated = await client.query<DraftRow>(
              `UPDATE app.form_drafts SET fields = $2::jsonb, version = version + $3, confirmed_version = NULL, status = $4, updated_at = $5 WHERE id = $1 RETURNING ${draftColumns}`,
              [
                row.id,
                JSON.stringify(fields),
                changed ? 1 : 0,
                missing(fields).length ? 'collecting' : 'ready',
                now,
              ],
            );
            const result = await draft(client, updated.rows[0]!);
            await saveOperation(client, run, 'form.update', requestId, requestHash, result, now);
            return result;
          });
        },
        submit(requestId, expectedVersion) {
          return transaction(async (client) => {
            const now = clock();
            const run = await leased(client, runId, token, now);
            await lockConversation(client, run.conversationId);
            const row = await requireDraft(client, runId, true);
            const previous = await receipt(client, row.id);
            if (previous) return previous;
            pending(run, requestId, 'confirm', expectedVersion);
            if (row.version !== expectedVersion)
              throw fail('FORM_VERSION_CONFLICT', '表单已更新，请重新核对最新版本。');
            const fields = await validateSubmission(client, row);
            const id = randomUUID();
            const result = consultationReceiptSchema.parse({
              id,
              draftId: row.id,
              reference: `DEMO-${id}`,
              submittedAt: now.toISOString(),
              isDemo: true,
            });
            await client.query(
              'INSERT INTO app.consultations (id, draft_id, reference, fields, submitted_at) VALUES ($1, $2, $3, $4::jsonb, $5)',
              [id, row.id, result.reference, JSON.stringify(fields), now],
            );
            await client.query(
              "UPDATE app.form_drafts SET status = 'submitted', confirmed_version = version, updated_at = $2 WHERE id = $1",
              [row.id, now],
            );
            await saveOperation(
              client,
              run,
              'form.submit',
              requestId,
              hash({ expectedVersion }),
              result,
              now,
            );
            return result;
          });
        },
      };
    },
    draft(digest, runId, now) {
      return transaction(async (client) => {
        await owned(client, digest, runId, now);
        return draft(client, await requireDraft(client, runId));
      }, true);
    },
    resume(digest, runId, value, now) {
      const input = resumeFormSchema.parse(value);
      const requestHash = hash(input);
      return transaction(async (client) => {
        const run = await owned(client, digest, runId, now, true);
        const old = await oldOperation(client, run, 'form.resume', input.requestId, requestHash);
        if (old) return { data: workflowRunSchema.parse(old.result), duplicate: true };
        await lockConversation(client, run.conversationId);
        const row = await requireDraft(client, runId, true);
        if (run.status !== 'waiting_input' || run.interruptId !== input.interruptId)
          throw fail('FORM_INTERRUPT_CONFLICT', '流程已发生变化，请重新读取最新表单。');
        if (row.version !== input.expectedVersion)
          throw fail('FORM_VERSION_CONFLICT', '表单已更新，请重新核对最新版本。');
        if (!['collecting', 'ready'].includes(row.status))
          throw fail('FORM_CLOSED', '表单已结束。');
        if (run.resumeCount >= 50)
          throw fail('FORM_RESUME_LIMIT', '续填次数已达到上限，请取消后重新创建。');
        const active = await client.query(
          "SELECT id FROM app.workflow_runs WHERE conversation_id = $1 AND status IN ('queued', 'running') AND id <> $2",
          [run.conversationId, run.id],
        );
        if (active.rows[0]) throw fail('RUN_ACTIVE', '当前会话还有任务正在处理，请稍后继续表单。');
        if (input.action === 'confirm') await validateSubmission(client, row);
        else if (input.fields)
          await validate(
            client,
            consultationFieldsSchema.parse({
              ...consultationFieldsSchema.parse(row.fields),
              ...input.fields,
            }),
          );
        await client.query(
          "UPDATE app.workflow_runs SET status = 'queued', pending_resume = $2::jsonb, attempts = 0, resume_count = resume_count + 1, error_code = NULL, error_message = NULL, updated_at = $3, response_deadline_at = $4 WHERE id = $1",
          [run.id, JSON.stringify(input), now, responseDeadline(now)],
        );
        const text =
          input.action === 'confirm'
            ? `确认提交参拍咨询预约（草稿版本${input.expectedVersion}）。`
            : (input.text ?? '已补充参拍咨询表单字段。');
        await message(client, run, 'user', text, 'resume', input.requestId, now);
        const result = await status(client, run.id);
        await saveOperation(client, run, 'form.resume', input.requestId, requestHash, result, now);
        return { data: result, duplicate: false };
      });
    },
    pause(runId, token, waiting, now) {
      const payload = z
        .object({
          interruptId: z.string().min(1).max(200),
          draftId: z.uuid(),
          draftVersion: z.number().int().positive(),
          prompt: z.string().min(1).max(20000),
          sources: z.array(answerSourceSchema).max(50).default([]),
        })
        .parse(waiting);
      return transaction(async (client) => {
        let run: Run;
        try {
          run = await leased(client, runId, token, now);
        } catch (error) {
          if (error instanceof ConversationError && error.code === 'RUN_LEASE_LOST') return false;
          throw error;
        }
        await lockConversation(client, run.conversationId);
        const row = await requireDraft(client, runId, true);
        if (
          row.id !== payload.draftId ||
          row.version !== payload.draftVersion ||
          !['collecting', 'ready'].includes(row.status)
        )
          throw fail('FORM_VERSION_CONFLICT', '表单已变化，不能保存旧暂停状态。');
        await client.query(
          "UPDATE app.workflow_runs SET status = 'waiting_input', interrupt_id = $2, pending_resume = NULL, lease_token = NULL, lease_until = NULL, updated_at = $3, response_deadline_at = NULL WHERE id = $1",
          [runId, payload.interruptId, now],
        );
        const outputKey = `interrupt:${payload.interruptId}`;
        const prior = await client.query(
          "SELECT id FROM app.messages WHERE run_id = $1 AND role = 'assistant' AND output_key = $2",
          [runId, outputKey],
        );
        if (!prior.rows[0]) {
          await message(
            client,
            run,
            'assistant',
            payload.prompt,
            outputKey,
            null,
            now,
            payload.sources,
          );
          await event(
            client,
            runId,
            'form.updated',
            '表单草稿已保存，请核对页面中的最新内容。',
            now,
          );
          await event(client, runId, 'run.waiting_input', payload.prompt, now);
        }
        if (run.taskId) {
          await client.query(
            `UPDATE app.workflow_tasks SET status = 'waiting_input', lease_token = NULL,
               lease_until = NULL, published = false, result = $4::jsonb
             WHERE run_id = $1 AND task_id = $2 AND lease_token = $3`,
            [
              runId,
              run.taskId,
              token,
              JSON.stringify({
                answer: payload.prompt,
                sources: payload.sources,
                feedback: 'feedback',
              }),
            ],
          );
          await publishTaskProgress(client, runId, now);
        }
        const pending = resumeFormSchema.safeParse(run.pendingResume);
        if (pending.success && pending.data.action === 'update') {
          // Release the active slot and enqueue the follow-up in the same transaction.
          // The original chat message supplies a unique creation key for the read-only run.
          const message = await client.query<{ id: string; sequence: number; question: string }>(
            `SELECT id, sequence, chat_follow_up AS question FROM app.messages
             WHERE conversation_id = $1 AND client_message_id = $2 AND run_id = $3 AND chat_follow_up IS NOT NULL`,
            [run.conversationId, pending.data.requestId, runId],
          );
          const source = message.rows[0];
          if (source) {
            const history = await readModelHistory(client, run.conversationId, source.sequence);
            await client.query(
              `INSERT INTO app.workflow_runs (id, conversation_id, user_message_id, input, execution_mode, history, created_at, updated_at, response_deadline_at)
               VALUES ($1, $2, $3, $4, 'read_only', $5::jsonb, $6, $6, $7)
               ON CONFLICT (user_message_id) DO NOTHING`,
              [
                randomUUID(),
                run.conversationId,
                source.id,
                source.question,
                JSON.stringify(history),
                now,
                run.responseDeadlineAt,
              ],
            );
          }
        }
        return true;
      });
    },
    close: () => pool.close(),
  };
}
