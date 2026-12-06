import { Client } from 'pg';
import { runEventSchema, type RunEvent } from '@gard/contracts';
import { createLazyPool } from '../db/pool.js';
import { ConversationError, notFound, unauthenticated } from './conversation-repository.js';

export type ConversationEventBatch = {
  data: (RunEvent & { conversationSeq: number; userMessageId: string })[];
  latestCursor: number;
  active: boolean;
  expiresAt: Date;
  lastActivityAt: Date;
};

export interface ConversationEventRepository {
  read(
    digest: string,
    conversationId: string,
    after: number | null,
    now: Date,
  ): Promise<ConversationEventBatch>;
  subscribe(conversationId: string, wake: () => void): Promise<() => void>;
  close(): Promise<void>;
}

type EventRow = Omit<RunEvent, 'createdAt'> & {
  createdAt: Date;
  conversationSeq: number;
  userMessageId: string;
};

/** Notifications only wake a reader. All payloads and cursors come from committed rows. */
export function createConversationEventRepository(
  getUrl: () => string | undefined = () => process.env.DATABASE_URL,
): ConversationEventRepository {
  const pool = createLazyPool(getUrl);
  const subscribers = new Map<string, Set<() => void>>();
  let listener: Client | undefined;
  let connecting: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function wakeAll() {
    for (const group of subscribers.values()) for (const wake of group) wake();
  }
  function reconnect() {
    if (closed || !subscribers.size || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (subscribers.size) void listen().catch(reconnect);
    }, 1000);
    retry.unref();
  }
  function listen(): Promise<void> {
    if (closed) return Promise.reject(new Error('Event listener closed'));
    if (connecting) return connecting;
    if (listener) return Promise.resolve();
    connecting = (async () => {
      const connectionString = getUrl();
      if (!connectionString) throw new Error('Missing event database');
      const client = new Client({
        connectionString,
        connectionTimeoutMillis: 3000,
        keepAlive: true,
      });
      const lost = () => {
        if (listener === client) {
          listener = undefined;
          reconnect();
        }
      };
      client.on('error', lost);
      client.on('end', lost);
      client.on('notification', (notice) => {
        if (notice.channel !== 'gard_conversation_events' || !notice.payload) return;
        for (const wake of subscribers.get(notice.payload) ?? []) wake();
      });
      try {
        await client.connect();
        await client.query('LISTEN gard_conversation_events');
        if (closed) throw new Error('Event listener closed');
        listener = client;
        // Catch up through any outage, including the interval before LISTEN committed.
        wakeAll();
      } catch (error) {
        await client.end().catch(() => {});
        throw error;
      }
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }

  return {
    async read(digest, conversationId, after, now) {
      // A single MVCC snapshot binds ownership, session expiry, active state and
      // the high-water mark to this page. LATERAL also returns metadata on empty pages.
      const result = await pool.get().query<
        EventRow & {
          ownedId: string | null;
          expiresAt: Date;
          latestCursor: number;
          active: boolean;
          lastActivityAt: Date;
        }
      >(
        `
        SELECT c.id AS "ownedId", s.expires_at AS "expiresAt", cur.last_seq AS "latestCursor", c.updated_at AS "lastActivityAt",
          EXISTS (SELECT 1 FROM app.workflow_runs r WHERE r.conversation_id=c.id
            AND r.status IN ('queued','running')) AS active, page.*
        FROM app.visitor_sessions s
        LEFT JOIN app.conversations c ON c.id=$2 AND c.visitor_id=s.visitor_id
        LEFT JOIN app.conversation_event_cursors cur ON cur.conversation_id=c.id
        LEFT JOIN LATERAL (
          SELECT e.id, e.run_id AS "runId", e.seq, e.conversation_seq AS "conversationSeq",
            e.type, e.message, e.task_id AS "taskId", e.created_at AS "createdAt", r.user_message_id AS "userMessageId"
          FROM app.run_events e JOIN app.workflow_runs r ON r.id=e.run_id
          WHERE e.conversation_id=c.id AND e.conversation_seq > $3::int
          ORDER BY e.conversation_seq LIMIT 100
        ) page ON true
        WHERE s.token_digest=$1 AND s.expires_at > $4
        ORDER BY page."conversationSeq"`,
        [digest, conversationId, after, now],
      );
      const metadata = result.rows[0];
      if (!metadata) throw unauthenticated();
      if (!metadata.ownedId) throw notFound();
      if (
        after !== null &&
        (!Number.isInteger(after) || after < 0 || after > metadata.latestCursor)
      )
        throw new ConversationError(
          400,
          'INVALID_EVENT_CURSOR',
          '事件游标无效，请重新读取会话状态。',
        );
      return {
        latestCursor: metadata.latestCursor,
        active: metadata.active,
        expiresAt: metadata.expiresAt,
        lastActivityAt: metadata.lastActivityAt,
        data: result.rows
          .filter((row) => row.id)
          .map((row) => ({
            ...runEventSchema.parse({ ...row, createdAt: row.createdAt.toISOString() }),
            conversationSeq: row.conversationSeq,
            userMessageId: row.userMessageId,
          })),
      };
    },
    async subscribe(conversationId, wake) {
      let group = subscribers.get(conversationId);
      if (!group) {
        group = new Set();
        subscribers.set(conversationId, group);
      }
      group.add(wake);
      const remove = () => {
        group.delete(wake);
        if (!group.size && subscribers.get(conversationId) === group)
          subscribers.delete(conversationId);
      };
      try {
        await listen();
        return remove;
      } catch (error) {
        remove();
        throw error;
      }
    },
    async close() {
      closed = true;
      clearTimeout(retry);
      wakeAll();
      subscribers.clear();
      await connecting?.catch(() => {});
      await Promise.all([listener?.end(), pool.close()]);
    },
  };
}
