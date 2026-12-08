import { describe, expect, it, vi } from 'vitest';
import { createFormRepository, validContact } from './form-repository.js';
import { createWorkflowRepository } from './workflow-repository.js';
import type { ConsultationFields, ResumeFormInput } from '@gard/contracts';

const id = '8ce38706-96c9-4c57-8bf4-6f3b18faf1be';
const requestId = 'e26ff7ad-011d-4daf-a272-09fca9b11148';
const mixedMessageId = 'c39241de-943d-4596-b193-a6e425fc850c';
const mixedQuestion = '这周末有什么拍卖会？';
const now = new Date('2026-11-27T00:00:00Z');
const fields: ConsultationFields = {
  name: '演示访客',
  contact: 'demo@example.com',
  auctionSessionId: 'demo-session',
  question: '演示咨询',
  consent: true,
};
const confirm: ResumeFormInput = {
  requestId,
  interruptId: 'interrupt-one',
  expectedVersion: 2,
  action: 'confirm',
  confirmed: true,
};
function fixture() {
  const run = {
    id,
    conversationId: id,
    visitorId: id,
    status: 'running',
    interruptId: 'interrupt-one',
    pendingResume: confirm as unknown,
    resumeCount: 1,
    userMessageId: id,
    createdAt: now,
    updatedAt: now,
    errorCode: null,
    errorMessage: null,
    lastEventSequence: 1,
  };
  let draft: Record<string, unknown> | null = {
    id,
    runId: id,
    conversationId: id,
    fields,
    version: 2,
    confirmedVersion: null,
    status: 'ready',
    updatedAt: now,
  };
  let receipt: Record<string, unknown> | null = null;
  const operations = new Map<string, { requestHash: string; result: unknown }>();
  let authenticated = true;
  let lease = true;
  let validAuction = true;
  let active = false;
  let failReceipt = false;
  let mixedMessage: { id: string; clientId: string; runId: string; question: string } | undefined;
  let failFollowUp = false;
  let waitingPersisted = false;
  let pendingWaiting = false;
  const followUps: { id: string; sourceMessageId: string; input: string; executionMode: string }[] =
    [];
  let pendingFollowUp: (typeof followUps)[number] | undefined;
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    let rows: unknown[] = [];
    if (sql === 'BEGIN') {
      pendingWaiting = false;
      pendingFollowUp = undefined;
    } else if (sql === 'COMMIT' && pendingWaiting) {
      waitingPersisted = true;
      run.status = 'waiting_input';
      run.pendingResume = null;
      if (pendingFollowUp) followUps.push(pendingFollowUp);
    } else if (sql.startsWith('SELECT visitor_id')) rows = authenticated ? [{ id }] : [];
    else if (sql.includes('JOIN app.conversations c ON c.id = r.conversation_id'))
      rows = (lease && !waitingPersisted) || !sql.includes('lease_token') ? [run] : [];
    else if (sql.startsWith('SELECT next_sequence')) rows = [{ sequence: 4 }];
    else if (sql.includes('FROM app.form_drafts WHERE run_id')) rows = draft ? [draft] : [];
    else if (sql.includes('FROM app.consultations WHERE draft_id')) rows = receipt ? [receipt] : [];
    else if (sql.startsWith('SELECT c.id FROM app.consultations')) rows = receipt ? [{ id }] : [];
    else if (sql.startsWith('SELECT a.id FROM app.auctions'))
      rows = validAuction ? [{ id: 'demo-session' }] : [];
    else if (sql.startsWith('SELECT request_hash'))
      rows = operations.has(`${values[2]}:${values[3]}`)
        ? [operations.get(`${values[2]}:${values[3]}`)]
        : [];
    else if (sql.startsWith('INSERT INTO app.idempotency_requests'))
      operations.set(`${values[3]}:${values[4]}`, {
        requestHash: String(values[5]),
        result: JSON.parse(String(values[6])),
      });
    else if (sql.startsWith('INSERT INTO app.form_drafts')) {
      draft = {
        id: values[0],
        runId: id,
        conversationId: id,
        fields: JSON.parse(String(values[3])),
        version: 1,
        confirmedVersion: null,
        status: 'collecting',
        updatedAt: now,
      };
      rows = [draft];
    } else if (sql.startsWith('UPDATE app.form_drafts SET fields')) {
      draft = {
        ...draft,
        fields: JSON.parse(String(values[1])),
        version: Number(draft?.version) + Number(values[2]),
        confirmedVersion: null,
        status: values[3],
      };
      rows = [draft];
    } else if (sql.startsWith('INSERT INTO app.consultations')) {
      if (failReceipt) throw new Error('simulated write failure');
      receipt = { id: values[0], draftId: values[1], reference: values[2], submittedAt: now };
    } else if (sql.startsWith("UPDATE app.workflow_runs SET status = 'waiting_input'"))
      pendingWaiting = true;
    else if (sql.startsWith('SELECT id, sequence, chat_follow_up') && mixedMessage) {
      if (
        values[0] === id &&
        values[1] === mixedMessage.clientId &&
        values[2] === mixedMessage.runId
      )
        rows = [{ id: mixedMessage.id, sequence: 3, question: mixedMessage.question }];
    } else if (sql.startsWith('SELECT role, COALESCE') && values[0] === id && values[1] === 3) {
      rows = [
        { role: 'assistant', content: '目录：/sessions/demo-first\n目录：/sessions/demo-second' },
        { role: 'user', content: '我的电话是１３８ ００１３ ８０００' },
      ];
    } else if (sql.startsWith('INSERT INTO app.workflow_runs') && mixedMessage) {
      if (failFollowUp) throw new Error('simulated follow-up insertion failure');
      if (values[1] === id && values[2] === mixedMessage.id)
        pendingFollowUp = {
          id: String(values[0]),
          sourceMessageId: mixedMessage.id,
          input: String(values[3]),
          executionMode: /'([^']+)', \$5::jsonb/.exec(sql)?.[1] ?? '',
        };
    } else if (sql.startsWith("UPDATE app.workflow_runs SET status = 'queued'"))
      run.status = 'queued';
    else if (sql.startsWith("UPDATE app.workflow_runs SET status = 'cancelled'")) {
      run.status = 'cancelled';
      lease = false;
    } else if (sql.startsWith("UPDATE app.form_drafts SET status = 'cancelled'") && draft)
      draft.status = 'cancelled';
    else if (sql.includes('FROM app.workflow_runs r WHERE r.id = $1')) rows = [run];
    else if (sql.startsWith('SELECT id, conversation_id') && sql.includes('FROM app.workflow_runs'))
      rows = [run];
    else if (sql.startsWith('SELECT id FROM app.workflow_runs'))
      rows = active ? [{ id: requestId }] : [];
    else if (sql.includes('RETURNING next_event_sequence'))
      rows = [{ seq: ++run.lastEventSequence }];
    return { rows, rowCount: rows.length };
  });
  const pool = {
    get: () => ({ connect: async () => ({ query, release: vi.fn() }) }),
    close: async () => {},
  };
  const repository = createFormRepository(
    pool as unknown as Parameters<typeof createFormRepository>[0],
  );
  const workflows = createWorkflowRepository(
    pool as unknown as Parameters<typeof createWorkflowRepository>[0],
  );
  return {
    repository,
    workflows,
    followUps,
    runtime: repository.runtime(id, requestId, () => now),
    query,
    run,
    setDraft(value: Record<string, unknown> | null) {
      draft = value;
    },
    setReceipt() {
      receipt = { id, draftId: id, reference: 'DEMO-existing', submittedAt: now };
    },
    setAuth(value: boolean) {
      authenticated = value;
    },
    setLease(value: boolean) {
      lease = value;
    },
    setAuction(value: boolean) {
      validAuction = value;
    },
    setActive(value: boolean) {
      active = value;
    },
    failReceipt() {
      failReceipt = true;
    },
    mixQuestion() {
      mixedMessage = {
        id: mixedMessageId,
        clientId: requestId,
        runId: id,
        question: mixedQuestion,
      };
      run.pendingResume = {
        action: 'update',
        requestId,
        interruptId: 'interrupt-one',
        expectedVersion: 1,
        fields: { name: '演示访客' },
      };
    },
    setFollowUpFailure(value: boolean) {
      failFollowUp = value;
    },
  };
}

describe('consultation transaction boundaries (mock driver, no database)', () => {
  it('validates contacts without accepting arbitrary text', () => {
    expect(validContact('demo@example.com')).toBe(true);
    expect(validContact('+86 138-0000-0000')).toBe(true);
    expect(validContact('not a contact')).toBe(false);
  });
  it('does not read a private draft for an unauthenticated identity', async () => {
    const f = fixture();
    f.setAuth(false);
    await expect(f.repository.draft('invalid', id, now)).rejects.toMatchObject({ status: 401 });
    expect(f.query.mock.calls.some(([sql]) => sql.includes('app.form_drafts'))).toBe(false);
  });
  it('rejects a stale worker before any draft mutation', async () => {
    const f = fixture();
    f.setLease(false);
    await expect(f.runtime.submit(requestId, 2)).rejects.toMatchObject({ code: 'RUN_LEASE_LOST' });
    expect(f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  });
  it('sanitizes model contact/auction candidates and never imports model consent', async () => {
    const f = fixture();
    f.setDraft(null);
    f.setAuction(false);
    const result = await f.runtime.ensure({ ...fields, contact: 'invalid' });
    expect(result.fields).toEqual({
      ...fields,
      contact: null,
      auctionSessionId: null,
      consent: null,
    });
    expect(result.missing).toEqual(['contact', 'auctionSessionId', 'consent']);
  });
  it('requires a persisted explicit confirm request for first submission', async () => {
    const f = fixture();
    f.run.pendingResume = null;
    await expect(f.runtime.submit(requestId, 2)).rejects.toMatchObject({
      code: 'FORM_RESUME_MISMATCH',
    });
    expect(
      f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.consultations')),
    ).toBe(false);
  });
  it('rejects stale version and unconsented forms', async () => {
    const f = fixture();
    f.run.pendingResume = { ...confirm, expectedVersion: 1 };
    await expect(f.runtime.submit(requestId, 1)).rejects.toMatchObject({
      code: 'FORM_VERSION_CONFLICT',
    });
    f.run.pendingResume = confirm;
    f.setDraft({
      id,
      runId: id,
      conversationId: id,
      fields: { ...fields, consent: false },
      version: 2,
      confirmedVersion: null,
      status: 'ready',
      updatedAt: now,
    });
    await expect(f.runtime.submit(requestId, 2)).rejects.toMatchObject({
      status: 422,
      code: 'FORM_CONSENT_REQUIRED',
    });
  });
  it('atomically writes receipt, confirmed version and idempotency result', async () => {
    const f = fixture();
    const result = await f.runtime.submit(requestId, 2);
    expect(result.isDemo).toBe(true);
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.includes("status = 'submitted', confirmed_version = version"),
      ),
    ).toBe(true);
    expect(
      f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.idempotency_requests')),
    ).toBe(true);
    expect(f.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });
  it('rolls back when receipt insertion fails', async () => {
    const f = fixture();
    f.failReceipt();
    await expect(f.runtime.submit(requestId, 2)).rejects.toThrow('simulated write failure');
    expect(f.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    expect(f.query.mock.calls.some(([sql]) => sql.includes("status = 'submitted'"))).toBe(false);
  });
  it('replays an existing receipt after checkpoint failure without another insert', async () => {
    const f = fixture();
    f.setReceipt();
    f.run.pendingResume = null;
    expect((await f.runtime.submit(requestId, 2)).reference).toBe('DEMO-existing');
    expect(f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  });
  it('returns accepted resume on identical retry even after run advances, but rejects changed payload', async () => {
    const f = fixture();
    f.run.status = 'waiting_input';
    const first = await f.repository.resume('digest', id, confirm, now);
    expect(first.duplicate).toBe(false);
    expect(f.run.status).toBe('queued');
    const repeat = await f.repository.resume('digest', id, confirm, now);
    expect(repeat).toEqual({ data: first.data, duplicate: true });
    await expect(
      f.repository.resume('digest', id, { ...confirm, expectedVersion: 3 }, now),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(
      f.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO app.messages')),
    ).toHaveLength(1);
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.includes('attempts = 0, resume_count = resume_count + 1'),
      ),
    ).toBe(true);
  });
  it('does not resume during another active question', async () => {
    const f = fixture();
    f.run.status = 'waiting_input';
    f.setActive(true);
    await expect(f.repository.resume('digest', id, confirm, now)).rejects.toMatchObject({
      code: 'RUN_ACTIVE',
    });
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.startsWith("UPDATE app.workflow_runs SET status = 'queued'"),
      ),
    ).toBe(false);
  });
  it.each([
    [{ contact: '暂未提供' }, 'FORM_INVALID_CONTACT'],
    [{ auctionSessionId: 'demo-missing' }, 'FORM_INVALID_AUCTION'],
  ] as const)('rejects invalid explicit card fields before enqueue (%s)', async (patch, code) => {
    const f = fixture();
    f.run.status = 'waiting_input';
    f.setAuction(false);
    await expect(
      f.repository.resume(
        'digest',
        id,
        {
          requestId,
          interruptId: 'interrupt-one',
          expectedVersion: 2,
          action: 'update',
          fields: patch,
        },
        now,
      ),
    ).rejects.toMatchObject({ status: 422, code });
    expect(f.query.mock.calls.some(([sql]) => sql.includes("SET status = 'queued'"))).toBe(false);
    expect(f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.messages'))).toBe(
      false,
    );
    expect(f.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  });
  it('refuses model-invented consent and revokes confirmation on an accepted field edit', async () => {
    const f = fixture();
    f.run.pendingResume = {
      requestId,
      interruptId: 'interrupt-one',
      expectedVersion: 2,
      action: 'update',
      text: '演示内容',
    };
    await expect(f.runtime.update(requestId, 2, { consent: true })).rejects.toMatchObject({
      code: 'FORM_RESUME_MISMATCH',
    });
    const updated = await f.runtime.update(requestId, 2, { question: '更正的演示咨询' });
    expect(updated.version).toBe(3);
    expect(updated.confirmedVersion).toBeNull();
  });
  it('cannot report a submitted consultation as cancelled', async () => {
    const f = fixture();
    f.setReceipt();
    await expect(f.workflows.cancel('digest', id, now)).rejects.toMatchObject({
      code: 'ALREADY_SUBMITTED',
    });
    expect(f.query.mock.calls.some(([sql]) => sql.includes("SET status = 'cancelled'"))).toBe(
      false,
    );
  });
  it('cancels a waiting draft once and prevents a late worker from saving a consultation', async () => {
    const f = fixture();
    f.run.status = 'waiting_input';
    await expect(f.workflows.cancel('digest', id, now)).resolves.toMatchObject({
      status: 'cancelled',
    });
    await expect(f.workflows.cancel('digest', id, now)).resolves.toMatchObject({
      status: 'cancelled',
    });
    expect((await f.repository.draft('digest', id, now)).status).toBe('cancelled');
    await expect(f.runtime.submit(requestId, 2)).rejects.toMatchObject({ code: 'RUN_LEASE_LOST' });
    const events = f.query.mock.calls.filter(([sql]) =>
      sql.startsWith('INSERT INTO app.run_events'),
    );
    expect(events.map(([, values]) => values?.[3])).toEqual(['run.cancelled']);
    expect(
      f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.consultations')),
    ).toBe(false);
  });
  it('persists a long pre-form answer with sources and waiting events in one transaction', async () => {
    const f = fixture();
    const sources = [
      {
        id: 'chunk',
        documentId: 'document',
        title: '演示资料',
        url: null,
        version: 'v1',
        excerpt: '资料',
      },
    ];
    const prompt = '演示回答'.repeat(1500);
    await expect(
      f.repository.pause(
        id,
        requestId,
        { interruptId: 'interrupt-one', draftId: id, draftVersion: 2, prompt, sources },
        now,
      ),
    ).resolves.toBe(true);
    const saved = f.query.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO app.messages'))!;
    expect(saved[1]![4]).toBe(prompt);
    expect(JSON.parse(String(saved[1]![9]))).toEqual(sources);
    expect(
      f.query.mock.calls.some(([sql]) => sql.includes("status = 'waiting_input', interrupt_id")),
    ).toBe(true);
    expect(
      f.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO app.run_events')),
    ).toHaveLength(2);
    expect(f.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
  });
  it('rejects a stale pause draft version without persisting a prompt', async () => {
    const f = fixture();
    await expect(
      f.repository.pause(
        id,
        requestId,
        { interruptId: 'interrupt-one', draftId: id, draftVersion: 1, prompt: '补充信息' },
        now,
      ),
    ).rejects.toMatchObject({ code: 'FORM_VERSION_CONFLICT' });
    expect(f.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO app.messages'))).toBe(
      false,
    );
  });
});

describe('mixed chat form-to-question handoff', () => {
  const waiting = {
    interruptId: 'interrupt-two',
    draftId: id,
    draftVersion: 2,
    prompt: '已记录称呼。',
  };

  it('saves the form pause and queues one read-only question from the original message in one transaction', async () => {
    const f = fixture();
    f.mixQuestion();
    await expect(f.repository.pause(id, requestId, waiting, now)).resolves.toBe(true);
    const calls = f.query.mock.calls;
    const pause = calls.findIndex(([sql]) =>
      sql.startsWith("UPDATE app.workflow_runs SET status = 'waiting_input'"),
    );
    const followUp = calls.findIndex(([sql]) => sql.startsWith('INSERT INTO app.workflow_runs'));
    expect(calls[0]?.[0]).toBe('BEGIN');
    expect(pause).toBeGreaterThan(0);
    expect(followUp).toBeGreaterThan(pause);
    expect(calls.at(-1)?.[0]).toBe('COMMIT');
    expect(calls[followUp]?.[0]).toContain('ON CONFLICT (user_message_id) DO NOTHING');
    expect(JSON.parse(String(calls[followUp]?.[1]?.[4]))).toEqual([
      { role: 'user', content: '我的电话是[联系方式]' },
      { role: 'assistant', content: '目录：/sessions/demo-first\n目录：/sessions/demo-second' },
    ]);
    expect(f.followUps).toEqual([
      {
        id: expect.any(String),
        sourceMessageId: mixedMessageId,
        input: mixedQuestion,
        executionMode: 'read_only',
      },
    ]);
    expect(
      calls.filter(
        ([sql, values]) => sql.startsWith('INSERT INTO app.messages') && values?.[3] === 'user',
      ),
    ).toHaveLength(0);
    expect(f.run).toMatchObject({ status: 'waiting_input', pendingResume: null });
    await expect(f.repository.pause(id, requestId, waiting, now)).resolves.toBe(false);
    expect(calls.filter(([sql]) => sql.startsWith('INSERT INTO app.workflow_runs'))).toHaveLength(
      1,
    );
  });

  it('rolls back the pause on follow-up insertion failure and retries from the pending resume', async () => {
    const f = fixture();
    f.mixQuestion();
    f.setFollowUpFailure(true);
    await expect(f.repository.pause(id, requestId, waiting, now)).rejects.toThrow(
      'simulated follow-up insertion failure',
    );
    expect(f.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
    expect(f.run).toMatchObject({ status: 'running', pendingResume: { requestId } });
    expect(f.followUps).toEqual([]);

    f.query.mockClear();
    f.setFollowUpFailure(false);
    await expect(f.repository.pause(id, requestId, waiting, now)).resolves.toBe(true);
    expect(f.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
    expect(
      f.query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO app.workflow_runs')),
    ).toHaveLength(1);
    expect(f.followUps).toHaveLength(1);
    expect(f.run).toMatchObject({ status: 'waiting_input', pendingResume: null });
  });
});
