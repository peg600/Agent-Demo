import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { consultationFieldsSchema, resumeFormSchema } from '@gard/contracts';
import type {
  Conversation,
  ConversationMessage,
  ConversationListQuery,
  ConversationListResponse,
  CreateConversationInput,
  CreateConversationResponse,
  SendMessageInput,
  SendMessageResponse,
  MessageListQuery,
  MessageListResponse,
  ConsultationPatch,
  FormDraft,
} from '@gard/contracts';
import { responseDeadline } from '../agent/ports.js';
import { createLazyPool } from '../db/pool.js';
import { findInvalidFormField, formValidationMessages } from './form-validation.js';

export class ConversationError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export const unauthenticated = () =>
  new ConversationError(401, 'SESSION_REQUIRED', '访客身份已失效，请重新建立会话。');
export const notFound = () =>
  new ConversationError(404, 'CONVERSATION_NOT_FOUND', '未找到该会话。');
export const conflict = () =>
  new ConversationError(409, 'IDEMPOTENCY_CONFLICT', '重试标识已用于不同内容，请使用新的标识。');

export type ChatDraftContext = {
  runId: string;
  interruptId: string;
  expectedVersion: number;
  missing: FormDraft['missing'];
};
export type ChatDispatch =
  | { kind: 'ask'; question: string }
  | { kind: 'clarify'; reply: string }
  | {
      kind: 'resume';
      runId: string;
      interruptId: string;
      expectedVersion: number;
      fields: Omit<ConsultationPatch, 'consent'>;
      question?: string;
    };

export interface ConversationRepository {
  establishSession(
    existingDigest: string | undefined,
    newDigest: string,
    now: Date,
    expiresAt: Date,
  ): Promise<{ reused: boolean; expiresAt: string }>;
  create(
    digest: string,
    input: CreateConversationInput,
    now: Date,
  ): Promise<CreateConversationResponse>;
  list(digest: string, query: ConversationListQuery, now: Date): Promise<ConversationListResponse>;
  detail(digest: string, id: string, now: Date): Promise<Conversation>;
  prepareChat?(
    digest: string,
    id: string,
    input: SendMessageInput,
    now: Date,
  ): Promise<
    | { duplicate: true; result: SendMessageResponse }
    | { duplicate: false; draft: ChatDraftContext | null }
  >;
  send(
    digest: string,
    id: string,
    input: SendMessageInput,
    now: Date,
    dispatch?: ChatDispatch,
  ): Promise<SendMessageResponse>;
  history(
    digest: string,
    id: string,
    query: MessageListQuery,
    now: Date,
  ): Promise<MessageListResponse>;
  close(): Promise<void>;
}

type ConversationRow = Omit<Conversation, 'createdAt' | 'updatedAt'> & {
  createdAt: Date;
  updatedAt: Date;
  nextSequence: number;
};
type MessageRow = Omit<ConversationMessage, 'createdAt'> & { createdAt: Date };
const conversationColumns =
  'id, title, created_at AS "createdAt", updated_at AS "updatedAt", message_count AS "messageCount", next_sequence AS "nextSequence"';
const messageColumns =
  'id, conversation_id AS "conversationId", client_message_id AS "clientMessageId", role, content, sequence, created_at AS "createdAt", run_id AS "runId", sources';
const conversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  title: row.title,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  messageCount: row.messageCount,
});
const message = (row: MessageRow): ConversationMessage => ({
  ...row,
  createdAt: row.createdAt.toISOString(),
});

export function createConversationRepository(pool = createLazyPool()): ConversationRepository {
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
  async function authenticated<T>(
    digest: string,
    now: Date,
    work: (client: PoolClient, owner: string) => Promise<T>,
    readOnly = false,
  ) {
    return transaction(async (client) => {
      const auth = await client.query<{ visitorId: string }>(
        'SELECT visitor_id AS "visitorId" FROM app.visitor_sessions WHERE token_digest = $1 AND expires_at > $2',
        [digest, now],
      );
      const owner = auth.rows[0]?.visitorId;
      if (!owner) throw unauthenticated();
      return work(client, owner);
    }, readOnly);
  }
  async function owned(client: PoolClient, owner: string, id: string, lock = false) {
    const found = await client.query<ConversationRow>(
      `SELECT ${conversationColumns} FROM app.conversations WHERE id = $1 AND visitor_id = $2${lock ? ' FOR UPDATE' : ''}`,
      [id, owner],
    );
    const row = found.rows[0];
    if (!row) throw notFound();
    return row;
  }
  async function previousSend(client: PoolClient, id: string, input: SendMessageInput) {
    const existing = await client.query<MessageRow & { outputKey?: string }>(
      `SELECT ${messageColumns}, output_key AS "outputKey" FROM app.messages WHERE conversation_id = $1 AND client_message_id = $2`,
      [id, input.clientMessageId],
    );
    const previous = existing.rows[0];
    if (!previous) return null;
    if (previous.content !== input.content) throw conflict();
    const { outputKey, ...row } = previous;
    const processing =
      outputKey === 'chat.clarify' ? 'clarified' : row.runId ? 'queued' : 'not_configured';
    return {
      data: message(row),
      duplicate: true,
      processing,
      runId: row.runId,
    } satisfies SendMessageResponse;
  }
  return {
    establishSession(existingDigest, newDigest, now, expiresAt) {
      return transaction(async (client) => {
        if (existingDigest) {
          const existing = await client.query<{ expiresAt: Date }>(
            'SELECT expires_at AS "expiresAt" FROM app.visitor_sessions WHERE token_digest = $1 AND expires_at > $2',
            [existingDigest, now],
          );
          if (existing.rows[0])
            return { reused: true, expiresAt: existing.rows[0].expiresAt.toISOString() };
        }
        const owner = randomUUID();
        await client.query('INSERT INTO app.visitors (id, created_at) VALUES ($1, $2)', [
          owner,
          now,
        ]);
        await client.query(
          'INSERT INTO app.visitor_sessions (token_digest, visitor_id, created_at, expires_at) VALUES ($1, $2, $3, $4)',
          [newDigest, owner, now, expiresAt],
        );
        return { reused: false, expiresAt: expiresAt.toISOString() };
      });
    },
    create(digest, input, now) {
      return authenticated(digest, now, async (client, owner) => {
        // Serialize creation per owner, including retries with the same client ID.
        await client.query('SELECT id FROM app.visitors WHERE id = $1 FOR UPDATE', [owner]);
        const existing = await client.query<ConversationRow>(
          `SELECT ${conversationColumns} FROM app.conversations WHERE visitor_id = $1 AND client_conversation_id = $2`,
          [owner, input.clientConversationId],
        );
        const previous = existing.rows[0];
        if (previous) {
          if (previous.title !== input.title) throw conflict();
          return { data: conversation(previous), duplicate: true };
        }
        const inserted = await client.query<ConversationRow>(
          `INSERT INTO app.conversations (id, visitor_id, client_conversation_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5) RETURNING ${conversationColumns}`,
          [randomUUID(), owner, input.clientConversationId, input.title, now],
        );
        return { data: conversation(inserted.rows[0]!), duplicate: false };
      });
    },
    list(digest, query, now) {
      return authenticated(
        digest,
        now,
        async (client, owner) => {
          const total = await client.query<{ count: number }>(
            'SELECT COUNT(*)::integer AS count FROM app.conversations WHERE visitor_id = $1',
            [owner],
          );
          const rows = await client.query<ConversationRow>(
            `SELECT ${conversationColumns} FROM app.conversations WHERE visitor_id = $1 ORDER BY updated_at DESC, id DESC LIMIT $2 OFFSET $3`,
            [owner, query.pageSize, (query.page - 1) * query.pageSize],
          );
          return {
            data: rows.rows.map(conversation),
            total: total.rows[0]!.count,
            page: query.page,
            pageSize: query.pageSize,
          };
        },
        true,
      );
    },
    detail(digest, id, now) {
      return authenticated(
        digest,
        now,
        async (client, owner) => conversation(await owned(client, owner, id)),
        true,
      );
    },
    prepareChat(digest, id, input, now) {
      return authenticated(
        digest,
        now,
        async (client, owner) => {
          await owned(client, owner, id);
          const previous = await previousSend(client, id, input);
          if (previous) return { duplicate: true, result: previous };
          const active = await client.query(
            "SELECT id FROM app.workflow_runs WHERE conversation_id = $1 AND status IN ('queued', 'running')",
            [id],
          );
          if (active.rowCount)
            throw new ConversationError(
              409,
              'RUN_ACTIVE',
              '当前会话还有任务正在处理，请等待完成或取消后再发送。',
            );
          const rows = await client.query<Omit<ChatDraftContext, 'missing'> & { fields: unknown }>(
            `SELECT r.id AS "runId", r.interrupt_id AS "interruptId", d.version AS "expectedVersion", d.fields
           FROM app.form_drafts d JOIN app.workflow_runs r ON r.id = d.run_id AND r.conversation_id = d.conversation_id
           WHERE d.conversation_id = $1 AND d.status IN ('collecting', 'ready') AND r.status = 'waiting_input' AND r.interrupt_id IS NOT NULL`,
            [id],
          );
          const draft = rows.rows[0];
          if (!draft) return { duplicate: false, draft: null };
          const { fields, ...context } = draft;
          const values = consultationFieldsSchema.parse(fields);
          const missing = (Object.keys(values) as FormDraft['missing']).filter((key) =>
            key === 'consent' ? values.consent !== true : !values[key],
          );
          return { duplicate: false, draft: { ...context, missing } };
        },
        true,
      );
    },
    send(digest, id, input, now, dispatch) {
      return authenticated(digest, now, async (client, owner) => {
        // Form operations lock the run before the conversation. Use the same order.
        const target =
          dispatch?.kind === 'resume'
            ? (
                await client.query<{
                  status: string;
                  interruptId: string | null;
                  resumeCount: number;
                }>(
                  `SELECT r.status, r.interrupt_id AS "interruptId", r.resume_count AS "resumeCount"
               FROM app.workflow_runs r JOIN app.conversations c ON c.id = r.conversation_id
               WHERE r.id = $1 AND r.conversation_id = $2 AND c.visitor_id = $3 FOR UPDATE OF r`,
                  [dispatch.runId, id, owner],
                )
              ).rows[0]
            : undefined;
        const current = await owned(client, owner, id, true);
        const previous = await previousSend(client, id, input);
        if (previous) return previous;
        const active = await client.query(
          "SELECT id FROM app.workflow_runs WHERE conversation_id = $1 AND status IN ('queued', 'running')",
          [id],
        );
        if (active.rowCount)
          throw new ConversationError(
            409,
            'RUN_ACTIVE',
            '当前会话还有任务正在处理，请等待完成或取消后再发送。',
          );
        if (current.nextSequence >= 2147483647)
          throw new ConversationError(
            409,
            'CONVERSATION_FULL',
            '该会话已达到消息数量上限，请新建会话。',
          );
        let formValidationNotice: string | undefined;
        if (dispatch?.kind === 'resume') {
          if (Object.hasOwn(dispatch.fields, 'consent'))
            throw new ConversationError(422, 'FORM_VALIDATION', '联系同意需要单独确认。');
          if (target?.status !== 'waiting_input' || target.interruptId !== dispatch.interruptId)
            throw new ConversationError(
              409,
              'FORM_INTERRUPT_CONFLICT',
              '预约状态已更新，请核对最新草稿后重试。',
            );
          if (target.resumeCount >= 50)
            throw new ConversationError(
              409,
              'FORM_RESUME_LIMIT',
              '续填次数已达到上限，请取消后重新创建。',
            );
          const drafts = await client.query<{ version: number; fields: unknown }>(
            "SELECT version, fields FROM app.form_drafts WHERE run_id = $1 AND conversation_id = $2 AND status IN ('collecting', 'ready') FOR UPDATE",
            [dispatch.runId, id],
          );
          const draft = drafts.rows[0];
          if (draft?.version !== dispatch.expectedVersion)
            throw new ConversationError(
              409,
              'FORM_VERSION_CONFLICT',
              '草稿已更新，请核对最新版本后重试。',
            );
          const resume = resumeFormSchema.parse({
            action: 'update',
            requestId: input.clientMessageId,
            interruptId: dispatch.interruptId,
            expectedVersion: dispatch.expectedVersion,
            fields: dispatch.fields,
          });
          const validationCode = await findInvalidFormField(
            client,
            consultationFieldsSchema.parse({
              ...consultationFieldsSchema.parse(draft.fields),
              ...dispatch.fields,
            }),
            now,
          );
          if (validationCode) {
            const validationMessage = formValidationMessages[validationCode];
            if (!dispatch.question)
              throw new ConversationError(422, validationCode, validationMessage);
            if (current.nextSequence >= 2147483646)
              throw new ConversationError(
                409,
                'CONVERSATION_FULL',
                '该会话已达到消息数量上限，请新建会话。',
              );
            formValidationNotice = `本次预约补充未保存。${validationMessage}我会继续处理你提出的问题。`;
          } else {
            const inserted = await client.query<MessageRow>(
              `INSERT INTO app.messages (id, conversation_id, client_message_id, role, content, sequence, created_at, run_id, chat_follow_up)
             VALUES ($1, $2, $3, 'user', $4, $5, $6, $7, $8) RETURNING ${messageColumns}`,
              [
                randomUUID(),
                id,
                input.clientMessageId,
                input.content,
                current.nextSequence,
                now,
                dispatch.runId,
                dispatch.question ?? null,
              ],
            );
            await client.query(
              "UPDATE app.workflow_runs SET status = 'queued', pending_resume = $2::jsonb, attempts = 0, resume_count = resume_count + 1, error_code = NULL, error_message = NULL, updated_at = $3, response_deadline_at = $4 WHERE id = $1",
              [dispatch.runId, JSON.stringify(resume), now, responseDeadline(now)],
            );
            await client.query(
              'UPDATE app.conversations SET next_sequence = next_sequence + 1, message_count = message_count + 1, updated_at = GREATEST(updated_at, $3) WHERE id = $1 AND visitor_id = $2',
              [id, owner, now],
            );
            return {
              data: message(inserted.rows[0]!),
              duplicate: false,
              processing: 'queued',
              runId: dispatch.runId,
            };
          }
        }
        if (dispatch?.kind === 'clarify') {
          if (current.nextSequence >= 2147483646)
            throw new ConversationError(
              409,
              'CONVERSATION_FULL',
              '该会话已达到消息数量上限，请新建会话。',
            );
          const inserted = await client.query<MessageRow>(
            `INSERT INTO app.messages (id, conversation_id, client_message_id, role, content, sequence, created_at, output_key)
             VALUES ($1, $2, $3, 'user', $4, $5, $6, 'chat.clarify') RETURNING ${messageColumns}`,
            [randomUUID(), id, input.clientMessageId, input.content, current.nextSequence, now],
          );
          await client.query(
            "INSERT INTO app.messages (id, conversation_id, role, content, sequence, created_at) VALUES ($1, $2, 'assistant', $3, $4, $5)",
            [randomUUID(), id, dispatch.reply, current.nextSequence + 1, now],
          );
          await client.query(
            'UPDATE app.conversations SET next_sequence = next_sequence + 2, message_count = message_count + 2, updated_at = GREATEST(updated_at, $3) WHERE id = $1 AND visitor_id = $2',
            [id, owner, now],
          );
          return {
            data: message(inserted.rows[0]!),
            duplicate: false,
            processing: 'clarified',
            runId: null,
          };
        }
        // Snapshot only prior turns, bounded independently of the model context window.
        const recent = await client.query<{ role: 'user' | 'assistant'; content: string }>(
          "SELECT role, LEFT(content, 4000) AS content FROM app.messages WHERE conversation_id = $1 AND role IN ('user', 'assistant') ORDER BY sequence DESC LIMIT 20",
          [id],
        );
        let remaining = 20000;
        const history = recent.rows
          .map((turn) => {
            const content = turn.content.slice(0, remaining);
            remaining -= content.length;
            return { role: turn.role, content };
          })
          .filter((turn) => turn.content.length > 0)
          .reverse();
        const inserted = await client.query<MessageRow>(
          `INSERT INTO app.messages (id, conversation_id, client_message_id, role, content, sequence, created_at, chat_follow_up)
           VALUES ($1, $2, $3, 'user', $4, $5, $6, $7) RETURNING ${messageColumns}`,
          [
            randomUUID(),
            id,
            input.clientMessageId,
            input.content,
            current.nextSequence,
            now,
            formValidationNotice ? dispatch?.question : null,
          ],
        );
        const runId = randomUUID();
        await client.query(
          'INSERT INTO app.workflow_runs (id, conversation_id, user_message_id, input, history, created_at, updated_at, response_deadline_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6, $7)',
          [
            runId,
            id,
            inserted.rows[0]!.id,
            dispatch?.question ?? input.content,
            JSON.stringify(history),
            now,
            responseDeadline(now),
          ],
        );
        if (dispatch?.kind === 'ask' || formValidationNotice)
          await client.query("UPDATE app.workflow_runs SET graph_version = 'qa-v1' WHERE id = $1", [
            runId,
          ]);
        await client.query('UPDATE app.messages SET run_id = $2 WHERE id = $1', [
          inserted.rows[0]!.id,
          runId,
        ]);
        inserted.rows[0]!.runId = runId;
        if (formValidationNotice)
          await client.query(
            "INSERT INTO app.messages (id, conversation_id, role, content, sequence, created_at) VALUES ($1, $2, 'assistant', $3, $4, $5)",
            [randomUUID(), id, formValidationNotice, current.nextSequence + 1, now],
          );
        await client.query(
          'UPDATE app.conversations SET next_sequence = next_sequence + $4, message_count = message_count + $4, updated_at = GREATEST(updated_at, $3) WHERE id = $1 AND visitor_id = $2',
          [id, owner, now, formValidationNotice ? 2 : 1],
        );
        return { data: message(inserted.rows[0]!), duplicate: false, processing: 'queued', runId };
      });
    },
    history(digest, id, query, now) {
      return authenticated(
        digest,
        now,
        async (client, owner) => {
          await owned(client, owner, id);
          const rows = await client.query<MessageRow>(
            `SELECT ${messageColumns} FROM app.messages WHERE conversation_id = $1 AND ($2::integer IS NULL OR sequence < $2) ORDER BY sequence DESC LIMIT $3`,
            [id, query.beforeSequence ?? null, query.limit + 1],
          );
          const hasMore = rows.rows.length > query.limit;
          const data = rows.rows.slice(0, query.limit).reverse().map(message);
          return { data, hasMore, nextBeforeSequence: hasMore ? data[0]!.sequence : null };
        },
        true,
      );
    },
    close: () => pool.close(),
  };
}
