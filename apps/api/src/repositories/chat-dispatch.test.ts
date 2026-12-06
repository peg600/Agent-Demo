import { describe, expect, it, vi } from 'vitest';
import { createConversationRepository } from './conversation-repository.js';

const conversationId = '91e21ea3-a6bf-403b-90dd-898af58e470a';
const owner = 'dd335312-1e82-4cb0-ac59-10d7f82ac6c7';
const formRunId = '2c214a38-63f3-429e-b136-c528027a2d77';
const clientMessageId = '3aa67b24-35f7-4486-a750-fd3fea06ab1c';
const now = new Date('2026-11-27T00:00:00Z');
const question = '这周末有什么拍卖会？';
const input = { clientMessageId, content: `我叫演示访客，${question}` };
const formUpdate = {
  kind: 'resume',
  runId: formRunId,
  interruptId: 'interrupt-one',
  expectedVersion: 2,
  fields: { name: '演示访客' },
} as const;
const dispatch = { ...formUpdate, question };

function fixture(version = 2, availableAuction = true) {
  const original = {
    id: '238b9991-b184-4f61-a7a8-f491f68217f1',
    conversationId,
    clientMessageId,
    role: 'user',
    content: input.content,
    sequence: 3,
    createdAt: now,
    runId: null as string | null,
    sources: [],
  };
  const form = {
    id: formRunId,
    runId: formRunId,
    conversationId,
    visitorId: owner,
    status: 'waiting_input',
    draftStatus: 'collecting',
    interruptId: dispatch.interruptId,
    draftVersion: version,
    version,
    expectedVersion: version,
    resumeCount: 2,
    fields: { name: null, contact: null, auctionSessionId: null, question: null, consent: null },
  };
  let inserted = false;
  let storedOutputKey = 'final';
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    let rows: unknown[] = [];
    if (sql.startsWith('SELECT visitor_id') && sql.includes('app.visitor_sessions')) {
      rows = [{ visitorId: owner, id: owner }];
    } else if (sql.includes('FROM app.conversations') && !sql.includes('JOIN')) {
      rows = [
        {
          id: conversationId,
          title: '演示',
          createdAt: now,
          updatedAt: now,
          messageCount: 2,
          nextSequence: 3,
        },
      ];
    } else if (sql.includes('FROM app.messages') && sql.includes('client_message_id =')) {
      rows = inserted ? [{ ...original, outputKey: storedOutputKey }] : [];
    } else if (sql.includes('SELECT') && sql.includes('app.form_drafts')) {
      rows = [form];
    } else if (sql.startsWith('SELECT a.id FROM app.auctions')) {
      rows = availableAuction ? [{ id: values[0] }] : [];
    } else if (
      sql.includes('SELECT') &&
      sql.includes('app.workflow_runs') &&
      !sql.includes('status IN')
    ) {
      rows = [form];
    } else if (sql.startsWith('INSERT INTO app.messages') && sql.includes("'user'")) {
      inserted = true;
      original.id = String(values[0]);
      original.content = String(values[3]);
      original.runId = sql.includes('run_id, chat_follow_up') ? String(values[6]) : null;
      storedOutputKey = sql.includes('chat.clarify') ? 'chat.clarify' : 'final';
      rows = [{ ...original }];
    } else if (sql.startsWith('UPDATE app.messages SET run_id')) {
      original.runId = String(values[1]);
    }
    return { rows, rowCount: rows.length };
  });
  const pool = {
    get: () => ({ connect: async () => ({ query, release: vi.fn() }) }),
    close: async () => {},
  };
  const repository = createConversationRepository(
    pool as unknown as Parameters<typeof createConversationRepository>[0],
  );
  return { query, repository };
}

describe('unified input message dispatch', () => {
  it('records a mixed message once, resumes the old run, and reuses the accepted route on retry', async () => {
    const { query, repository } = fixture();
    const first = await repository.send('digest', conversationId, input, now, dispatch);
    expect(first).toMatchObject({
      data: { clientMessageId, content: input.content, runId: formRunId },
      duplicate: false,
      processing: 'queued',
      runId: formRunId,
    });
    await expect(repository.prepareChat!('digest', conversationId, input, now)).resolves.toEqual({
      duplicate: true,
      result: { ...first, duplicate: true },
    });
    await expect(repository.send('digest', conversationId, input, now, dispatch)).resolves.toEqual({
      ...first,
      duplicate: true,
    });
    await expect(
      repository.send('digest', conversationId, { ...input, content: '其他内容' }, now, dispatch),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const originalWrites = query.mock.calls.filter(([sql]) =>
      sql.startsWith('INSERT INTO app.messages'),
    );
    expect(originalWrites).toHaveLength(1);
    expect(originalWrites[0]?.[1]).toEqual(expect.arrayContaining([input.content]));
    const resumeWrites = query.mock.calls.filter(
      ([sql]) => sql.includes('pending_resume') && sql.startsWith('UPDATE'),
    );
    expect(resumeWrites).toHaveLength(1);
    const [, values] = resumeWrites[0]!;
    const payload = values?.find((value) => typeof value === 'string' && value.startsWith('{'));
    expect(JSON.parse(String(payload))).toEqual({
      action: 'update',
      requestId: clientMessageId,
      interruptId: dispatch.interruptId,
      expectedVersion: 2,
      fields: { name: '演示访客' },
    });
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.workflow_runs'))).toBe(
      false,
    );
  });

  it('rejects a stale draft before accepting a mixed message or queuing either action', async () => {
    const { query, repository } = fixture(3);
    await expect(
      repository.send('digest', conversationId, input, now, dispatch),
    ).rejects.toMatchObject({ code: 'FORM_VERSION_CONFLICT' });
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.messages'))).toBe(
      false,
    );
    expect(
      query.mock.calls.some(([sql]) => sql.includes('pending_resume') && sql.startsWith('UPDATE')),
    ).toBe(false);
    expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });

  it.each([
    [{ contact: '暂未提供' }, 'FORM_INVALID_CONTACT'],
    [{ auctionSessionId: 'demo-expired' }, 'FORM_INVALID_AUCTION'],
  ] as const)(
    'rejects invalid chat fields before saving or enqueueing (%s)',
    async (fields, code) => {
      const { query, repository } = fixture(2, false);
      await expect(
        repository.send('digest', conversationId, input, now, { ...formUpdate, fields }),
      ).rejects.toMatchObject({ status: 422, code });
      expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
      expect(query.mock.calls.some(([sql]) => sql.includes('pending_resume'))).toBe(false);
      expect(query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    },
  );

  it('notifies about rejected fields and queues only the question once for mixed input', async () => {
    const { query, repository } = fixture(2, false);
    const rejectedPatch = { ...dispatch, fields: { auctionSessionId: 'demo-expired' } };
    const result = await repository.send('digest', conversationId, input, now, rejectedPatch);
    expect(result).toMatchObject({ processing: 'queued', duplicate: false });
    expect(result.runId).not.toBe(formRunId);
    await expect(
      repository.send('digest', conversationId, input, now, rejectedPatch),
    ).resolves.toEqual({ ...result, duplicate: true });

    const notice = query.mock.calls.filter(
      ([sql]) => sql.startsWith('INSERT INTO app.messages') && sql.includes("'assistant'"),
    );
    expect(notice).toHaveLength(1);
    expect(notice[0]?.[1]).toEqual(
      expect.arrayContaining([expect.stringContaining('预约补充未保存。拍场已结束或不可预约'), 4]),
    );
    const questionRuns = query.mock.calls.filter(([sql]) =>
      sql.startsWith('INSERT INTO app.workflow_runs'),
    );
    expect(questionRuns).toHaveLength(1);
    expect(questionRuns[0]?.[1]).toEqual(expect.arrayContaining([result.data.id, question]));
    const userMessage = query.mock.calls.find(
      ([sql]) => sql.startsWith('INSERT INTO app.messages') && sql.includes("'user'"),
    );
    expect(userMessage?.[0]).toContain('chat_follow_up');
    expect(userMessage?.[1]?.at(-1)).toBe(question);
    expect(query.mock.calls.some(([sql]) => sql.includes("graph_version = 'qa-v1'"))).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('pending_resume'))).toBe(false);
    expect(query.mock.calls.find(([sql]) => sql.includes('message_count + $4'))?.[1]?.[3]).toBe(2);
  });

  it('queues a standalone question as read-only while the form remains waiting', async () => {
    const { query, repository } = fixture();
    const result = await repository.send(
      'digest',
      conversationId,
      { clientMessageId, content: question },
      now,
      { kind: 'ask', question },
    );
    expect(result.runId).toBeTruthy();
    expect(result.runId).not.toBe(formRunId);
    const questionWrite = query.mock.calls.find(([sql]) =>
      sql.startsWith('INSERT INTO app.workflow_runs'),
    );
    expect(questionWrite?.[1]).toEqual(expect.arrayContaining([result.data.id, question]));
    expect(query.mock.calls.some(([sql]) => sql.includes("graph_version = 'qa-v1'"))).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('pending_resume'))).toBe(false);
  });

  it('persists a chat clarification once without queuing or resuming a run', async () => {
    const { query, repository } = fixture();
    const message = { clientMessageId, content: '算了' };
    const result = await repository.send('digest', conversationId, message, now, {
      kind: 'clarify',
      reply: '请说明是否要取消预约。',
    });
    expect(result).toMatchObject({ processing: 'clarified', runId: null });
    await expect(repository.prepareChat!('digest', conversationId, message, now)).resolves.toEqual({
      duplicate: true,
      result: { ...result, duplicate: true },
    });
    expect(
      query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO app.messages')),
    ).toHaveLength(2);
    expect(
      query.mock.calls.some(
        ([sql]) => sql.includes('INSERT INTO app.workflow_runs') || sql.includes('pending_resume'),
      ),
    ).toBe(false);
  });
});
