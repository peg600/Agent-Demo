import { describe, expect, it, vi } from 'vitest';
import { createWorkflowRepository } from './workflow-repository.js';
import { createConversationRepository } from './conversation-repository.js';

// Driver doubles verify transaction boundaries, not PostgreSQL locking or SQL execution.
function driver(reply: (sql: string, values: unknown[]) => unknown[]) {
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const rows = reply(sql, values);
    return { rows, rowCount: rows.length };
  });
  const release = vi.fn();
  const pool = {
    get: () => ({ connect: async () => ({ query, release }) }),
    close: async () => {},
  };
  return {
    query,
    release,
    conversations: createConversationRepository(
      pool as unknown as Parameters<typeof createConversationRepository>[0],
    ),
    repository: createWorkflowRepository(
      pool as unknown as Parameters<typeof createWorkflowRepository>[0],
    ),
  };
}
const now = new Date('2026-11-27T00:00:00Z');
const id = '8ce38706-96c9-4c57-8bf4-6f3b18faf1be';
const token = 'e26ff7ad-011d-4daf-a272-09fca9b11148';

describe('workflow repository transaction boundary', () => {
  it('rejects a retry key already bound to another task before changing the saved plan', async () => {
    const { repository, query } = driver((sql) => {
      if (sql.includes('FROM app.visitor_sessions')) return [{ id }];
      if (sql.includes('FOR UPDATE OF r')) return [{ visitor: id }];
      if (sql.includes('scope = $4 AND request_id')) return [{ requestHash: 'task:A' }];
      return [];
    });
    await expect(repository.retryQuestion!('digest', id, token, now, 'B')).rejects.toMatchObject({
      status: 409,
      code: 'QUESTION_RETRY_CONFLICT',
    });
    expect(query.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('UPDATE'))).toEqual(
      [],
    );
  });
  it('retries only a failed mixed-message question once per request with a fresh checkpoint', async () => {
    let accepted = false;
    const { repository, query } = driver((sql) => {
      if (sql.includes('FROM app.visitor_sessions')) return [{ id }];
      if (sql.includes('FOR UPDATE OF r'))
        return [
          {
            id,
            conversationId: id,
            userMessageId: token,
            status: 'failed',
            retryableQuestion: true,
            createdAt: now,
            updatedAt: now,
            errorCode: 'CHAT_QUESTION_FAILED',
            errorMessage: '请重试',
            lastEventSequence: 4,
          },
        ];
      if (sql.includes('scope = $4 AND request_id')) return accepted ? [{ seen: true }] : [];
      if (sql.startsWith('INSERT INTO app.idempotency_requests')) accepted = true;
      return [];
    });
    await expect(repository.retryQuestion!('digest', id, token, now)).resolves.toMatchObject({
      id,
      status: 'queued',
      errorCode: null,
      lastEventSequence: 4,
      retryableQuestion: false,
      responseDeadlineAt: new Date(now.getTime() + 15_000).toISOString(),
    });
    // A lost response followed by another failure must not enqueue the same request again.
    await expect(repository.retryQuestion!('digest', id, token, now)).resolves.toMatchObject({
      id,
      status: 'failed',
    });
    const updates = query.mock.calls.filter(([sql]) => sql.includes('checkpoint_id = $3'));
    expect(updates).toHaveLength(1);
    expect(updates[0]?.[1]?.[2]).not.toBe(token);
    expect(updates[0]?.[1]?.[2]).toMatch(/^[\da-f-]{36}$/);
    expect(updates[0]?.[1]?.[3]).toEqual(new Date(now.getTime() + 15_000));
    expect(query.mock.calls.some(([sql]) => sql.includes('app.form_drafts SET'))).toBe(false);
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.messages'))).toBe(
      false,
    );
  });

  it('expires a bounded batch of overdue runs and records failure before committing', async () => {
    const { repository, query } = driver((sql) => {
      if (sql.includes('SKIP LOCKED')) return [{ id }];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: 1 }];
      return [];
    });
    await repository.expireResponses!(now);
    const expiry = query.mock.calls.find(([sql]) => sql.includes('SKIP LOCKED'));
    expect(expiry?.[0]).toMatch(/status IN \('queued', 'running'\) AND pending_resume IS NULL/);
    expect(expiry?.[0]).toContain('response_deadline_at <= $1');
    expect(expiry?.[1]).toEqual([now]);
    const failed = query.mock.calls.find(([sql]) =>
      sql.includes("SET status = 'failed', error_code = $2"),
    );
    expect(failed?.[1]).toEqual([id, 'RUN_TIMEOUT', expect.any(String), now]);
    const event = query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO app.run_events'));
    expect(event?.[1]).toEqual([
      expect.any(String),
      id,
      1,
      'run.failed',
      expect.any(String),
      null,
      now,
    ]);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });

  it('never claims an overdue read-only run even when the expiry sweep has not run', async () => {
    const rows = [
      {
        id,
        graphVersion: 'agent-v2',
        executionMode: 'read_only',
        responseDeadlineAt: now,
        pendingResume: null,
      },
      {
        id: token,
        conversationId: id,
        input: '参拍',
        graphVersion: 'agent-v2',
        executionMode: 'read_only',
        attempts: 0,
        history: [],
        responseDeadlineAt: new Date(now.getTime() + 200),
        pendingResume: null,
      },
    ];
    const { repository, query } = driver((sql) => {
      if (sql.includes('SKIP LOCKED')) return [rows.shift()];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: 1 }];
      return [];
    });
    await expect(repository.claim(now, 20)).resolves.toMatchObject({
      runId: token,
      responseDeadlineAt: new Date(now.getTime() + 200),
    });
    const claimed = query.mock.calls.filter(([sql]) =>
      sql.startsWith("UPDATE app.workflow_runs SET status = 'running'"),
    );
    expect(claimed.map(([, values]) => values?.[0])).toEqual([token]);
    expect(claimed[0]?.[1]?.[2]).toEqual(new Date(now.getTime() + 20_000));
  });

  it('publishes the existing receipt when a confirmation run exhausts recovery after its business commit', async () => {
    let calls = 0;
    let sequence = 0;
    const reference = `DEMO-${id}`;
    const { repository, query } = driver((sql) => {
      if (sql.includes('SKIP LOCKED') && calls++ === 0)
        return [
          {
            id,
            conversationId: id,
            attempts: 3,
            graphVersion: 'agent-v2',
            executionMode: 'standard',
            pendingResume: { action: 'confirm' },
          },
        ];
      if (sql.includes('SELECT c.reference FROM app.consultations')) return [{ reference }];
      if (sql.includes('SELECT next_sequence')) return [{ sequence: 2 }];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: ++sequence }];
      return [];
    });
    await expect(repository.claim(now, 20)).resolves.toBeNull();
    const events = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO app.run_events'));
    expect(events.map(([, values]) => values?.[3])).toEqual(['answer.delta', 'run.completed']);
    expect(events[0]?.[1]?.[4]).toContain(reference);
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.consultations'))).toBe(
      false,
    );
    expect(query.mock.calls.some(([sql]) => sql.includes("SET status = 'failed'"))).toBe(false);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });

  it('terminalizes an invalid stored resume without repeatedly rolling back the claim', async () => {
    let calls = 0;
    const { repository, query } = driver((sql) => {
      if (sql.includes('SKIP LOCKED') && calls++ === 0)
        return [
          {
            id,
            conversationId: id,
            input: '续填',
            history: [],
            attempts: 0,
            graphVersion: 'agent-v2',
            executionMode: 'standard',
            pendingResume: { action: 'unknown' },
          },
        ];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: 1 }];
      return [];
    });
    await expect(repository.claim(now, 20)).resolves.toBeNull();
    const failed = query.mock.calls.find(([sql]) => sql.includes("SET status = 'failed'"));
    expect(failed?.[1]).toEqual([id, 'INVALID_RESUME', expect.any(String), now]);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });
  it('parks an exhausted valid resume with its draft, accepted command and checkpoint intact', async () => {
    const resume = {
      action: 'update',
      fields: { name: '小李' },
      expectedVersion: 2,
      requestId: token,
      interruptId: 'native',
    };
    let scanned = false;
    const { query, repository } = driver((sql) => {
      if (sql.includes('SKIP LOCKED') && !scanned) {
        scanned = true;
        return [
          {
            id,
            conversationId: id,
            graphVersion: 'agent-v2',
            executionMode: 'standard',
            attempts: 3,
            pendingResume: resume,
          },
        ];
      }
      if (sql.includes("SET status = 'failed', error_code = 'FORM_RECOVERY_PAUSED'"))
        return [{ id }];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: 7 }];
      return [];
    });
    await expect(repository.claim(now, 20)).resolves.toBeNull();
    const statements = query.mock.calls.map(([sql]) => sql);
    expect(
      statements.some(
        (sql) =>
          sql.includes("error_code = 'FORM_RECOVERY_PAUSED'") &&
          sql.includes("status IN ('collecting', 'ready')"),
      ),
    ).toBe(true);
    expect(
      statements.some((sql) =>
        /SET (fields|pending_resume|checkpoint_id)|UPDATE app.form_drafts/.test(sql),
      ),
    ).toBe(false);
    expect(
      query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO app.run_events'))?.[1]?.[3],
    ).toBe('run.failed');
  });
  it('retries only the parked form operation, fenced by the failure sequence and idempotency key', async () => {
    let applied = false;
    const parked = {
      id,
      conversationId: id,
      userMessageId: token,
      status: 'failed',
      retryableForm: true,
      createdAt: now,
      updatedAt: now,
      errorCode: 'FORM_RECOVERY_PAUSED',
      errorMessage: '草稿已保留',
      lastEventSequence: 7,
    };
    const { query, repository } = driver((sql) => {
      if (sql.includes('FROM app.visitor_sessions')) return [{ id }];
      if (sql.includes('FOR UPDATE OF r')) return [parked];
      if (sql.includes('scope = $4 AND request_id')) return applied ? [{ requestHash: '7' }] : [];
      if (sql.startsWith('INSERT INTO app.idempotency_requests')) applied = true;
      return [];
    });
    await expect(repository.retryForm!('digest', id, token, now, 6)).rejects.toMatchObject({
      code: 'FORM_RETRY_CONFLICT',
    });
    await expect(repository.retryForm!('digest', id, token, now, 7)).resolves.toMatchObject({
      status: 'queued',
      retryableForm: false,
    });
    await repository.retryForm!('digest', id, token, now, 7);
    await expect(repository.retryForm!('digest', id, token, now, 9)).rejects.toMatchObject({
      code: 'FORM_RETRY_CONFLICT',
    });
    const writes = query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE app.workflow_runs'));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).not.toMatch(/checkpoint_id|pending_resume|resume_count/);
    expect(
      query.mock.calls.some(
        ([sql]) =>
          sql.startsWith('INSERT INTO app.messages') || sql.startsWith('UPDATE app.form_drafts'),
      ),
    ).toBe(false);
  });

  it('only cancels a retained draft at the observed failure sequence', async () => {
    const current = {
      id,
      conversationId: id,
      userMessageId: token,
      status: 'failed',
      retryableForm: true,
      createdAt: now,
      updatedAt: now,
      errorCode: 'FORM_RECOVERY_PAUSED',
      errorMessage: '草稿已保留',
      lastEventSequence: 7,
    };
    const { repository, query } = driver((sql) => {
      if (sql.includes('FROM app.visitor_sessions')) return [{ id }];
      if (sql.includes('FOR UPDATE OF r')) return [current];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: 8 }];
      if (sql.includes('FROM app.workflow_runs r WHERE r.id = $1'))
        return [{ ...current, status: 'cancelled', retryableForm: false }];
      return [];
    });
    await expect(repository.cancel('digest', id, now, 6)).rejects.toMatchObject({
      code: 'FORM_RETRY_CONFLICT',
    });
    await expect(repository.cancel('digest', id, now, 7)).resolves.toMatchObject({
      status: 'cancelled',
    });
    const closed = query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE app.form_drafts'));
    expect(closed).toHaveLength(1);
    expect(closed[0]?.[1]).toEqual([id, now]);
  });
  it('does not publish an answer after cancellation or lease loss', async () => {
    const { repository, query, release } = driver(() => []);
    await expect(
      repository.complete(id, token, { answer: '回答', sources: [] }, now),
    ).resolves.toBe(false);
    expect(query.mock.calls.map(([sql]) => sql)).toHaveLength(3);
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
    expect(release).toHaveBeenCalledOnce();
  });
  it('rolls back the final message when its durable event cannot be written', async () => {
    const { repository, query, release } = driver((sql) => {
      if (sql.includes('lease_token = $2') && sql.startsWith('SELECT'))
        return [{ conversationId: id }];
      if (sql.includes('SELECT next_sequence')) return [{ sequence: 2 }];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: 1 }];
      if (sql.startsWith('INSERT INTO app.run_events'))
        throw new Error('simulated storage failure');
      return [];
    });
    await expect(
      repository.complete(id, token, { answer: '回答', sources: [] }, now),
    ).rejects.toThrow('simulated storage failure');
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.messages'))).toBe(true);
    expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    expect(query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });
  it('rejects an invalid answer before acquiring a database connection', () => {
    const { repository, query } = driver(() => []);
    expect(() =>
      repository.complete(id, token, { answer: 'x'.repeat(20001), sources: [] }, now),
    ).toThrow();
    expect(query).not.toHaveBeenCalled();
  });
  it('rejects unauthenticated reads without querying workflow data', async () => {
    const { repository, query } = driver(() => []);
    await expect(repository.detail('unknown-digest', id, now)).rejects.toMatchObject({
      status: 401,
    });
    expect(query.mock.calls.some(([sql]) => sql.includes('app.workflow_runs'))).toBe(false);
    expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });
  it('saves final text, sources and completion events in one successful transaction', async () => {
    let seq = 0;
    const { repository, query } = driver((sql) => {
      if (sql.includes('lease_token = $2') && sql.startsWith('SELECT'))
        return [{ conversationId: id }];
      if (sql.includes('SELECT next_sequence')) return [{ sequence: 2 }];
      if (sql.includes('RETURNING next_event_sequence')) return [{ seq: ++seq }];
      return [];
    });
    await expect(
      repository.complete(
        id,
        token,
        {
          answer: '回答',
          sources: [
            {
              id: 's1',
              documentId: 'd1',
              title: '演示须知',
              url: null,
              version: '1',
              excerpt: '证据',
            },
          ],
        },
        now,
      ),
    ).resolves.toBe(true);
    const events = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO app.run_events'));
    expect(events.map(([, values]) => values?.[3])).toEqual([
      'answer.delta',
      'source',
      'run.completed',
    ]);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });
});

describe('conversation message and run atomicity', () => {
  const turn = {
    id,
    conversationId: id,
    clientMessageId: id,
    role: 'user',
    content: '问题',
    sequence: 1,
    createdAt: now,
    runId: null,
    sources: [],
  };
  function response(sql: string) {
    if (sql.includes('FROM app.visitor_sessions')) return [{ visitorId: id }];
    if (sql.includes('FROM app.conversations'))
      return [
        { id, title: '新会话', createdAt: now, updatedAt: now, messageCount: 0, nextSequence: 1 },
      ];
    if (sql.startsWith('INSERT INTO app.messages')) return [{ ...turn }];
    return [];
  }
  it('atomically queues a new user message with bounded prior history', async () => {
    const { conversations, query } = driver((sql) =>
      sql.includes("sequence < $2 AND role IN ('user', 'assistant')")
        ? Array.from({ length: 20 }, () => ({ role: 'user', content: 'a'.repeat(4000) }))
        : response(sql),
    );
    const result = await conversations.send(
      'digest',
      id,
      { clientMessageId: id, content: '问题' },
      now,
    );
    expect(result.processing).toBe('queued');
    expect(result.runId).toBe(result.data.runId);
    const createRun = query.mock.calls.find(([sql]) =>
      sql.startsWith('INSERT INTO app.workflow_runs'),
    );
    expect(createRun?.[1]?.at(-1)).toBe('standard');
    const history = JSON.parse(String(createRun![1]![4])) as { content: string }[];
    expect(history.reduce((sum, item) => sum + item.content.length, 0)).toBe(20000);
    expect(query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });
  it('rolls back the user message if queue insertion fails', async () => {
    const { conversations, query } = driver((sql) => {
      if (sql.startsWith('INSERT INTO app.workflow_runs')) throw new Error('queue unavailable');
      return response(sql);
    });
    await expect(
      conversations.send('digest', id, { clientMessageId: id, content: '问题' }, now),
    ).rejects.toThrow('queue unavailable');
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.messages'))).toBe(true);
    expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });
  it('returns an old saved message without creating a workflow on retry', async () => {
    const { conversations, query } = driver((sql) =>
      sql.includes('client_message_id = $2') ? [turn] : response(sql),
    );
    const result = await conversations.send(
      'digest',
      id,
      { clientMessageId: id, content: '问题' },
      now,
    );
    expect(result).toMatchObject({ duplicate: true, processing: 'not_configured', runId: null });
    expect(query.mock.calls.some(([sql]) => sql.includes('app.workflow_runs'))).toBe(false);
  });
  it('rejects another active run before creating a new message', async () => {
    const { conversations, query } = driver((sql) =>
      sql.includes('FROM app.workflow_runs') ? [{ id }] : response(sql),
    );
    await expect(
      conversations.send('digest', id, { clientMessageId: id, content: '问题' }, now),
    ).rejects.toMatchObject({ status: 409, code: 'RUN_ACTIVE' });
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  });
});
