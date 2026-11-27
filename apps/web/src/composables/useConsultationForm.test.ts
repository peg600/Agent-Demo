import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FormDraft, WorkflowRun } from '@gard/contracts';
import { useConsultationForm } from './useConsultationForm.js';

const conversationId = '857a9b9c-849c-48dc-af02-e1094ba56bf2';
const runId = 'c80de3f1-57be-400b-bbda-69369a5769b3';
const otherRunId = 'f1a19c66-a8bf-40c5-97f7-0842072acb75';
const otherConversationId = '93d49f78-51e7-4077-88c3-73053f112351';
const draftId = 'b352fc7b-77bd-43c0-90bc-7d3ec085fe44';
const timestamp = '2026-11-27T00:00:00Z';
const waiting: WorkflowRun = {
  id: runId,
  conversationId,
  userMessageId: 'a93dcf07-466c-408e-8e23-684f57d516ad',
  status: 'waiting_input',
  createdAt: timestamp,
  updatedAt: timestamp,
  lastEventSequence: 2,
  interruptId: 'interrupt-1',
  errorCode: null,
  errorMessage: null,
  formDraftId: draftId,
};
const draft: FormDraft = {
  id: draftId,
  runId,
  conversationId,
  version: 1,
  status: 'ready',
  confirmedVersion: null,
  missing: [],
  fields: {
    name: '演示用户',
    contact: 'demo@example.test',
    auctionSessionId: 'demo-test',
    question: '预展咨询',
    consent: true,
  },
  receipt: null,
  updatedAt: timestamp,
};
const json = (data: unknown, duplicate?: boolean) =>
  new Response(JSON.stringify({ data, ...(duplicate === undefined ? {} : { duplicate }) }), {
    headers: { 'Content-Type': 'application/json' },
  });
afterEach(() => vi.unstubAllGlobals());
function setup(isBusy = () => false) {
  const onUnauthorized = vi.fn();
  const onAccepted = vi.fn(async () => {});
  const state = useConsultationForm({ isBusy, onUnauthorized, onAccepted });
  return { state, onUnauthorized, onAccepted };
}
describe('consultation form ownership and resume intent in the browser', () => {
  it('does not let a stale form refresh overwrite an accepted queued resume', async () => {
    let finishWrite!: (response: Response) => void;
    let finishRead!: (response: Response) => void;
    let reads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.body)
          return new Promise<Response>((resolve) => {
            finishWrite = resolve;
          });
        if (++reads === 1) return Promise.resolve(json(draft));
        return new Promise<Response>((resolve) => {
          finishRead = resolve;
        });
      }),
    );
    const { state } = setup();
    await state.load(conversationId, [waiting]);
    const writing = state.resume({ action: 'update', fields: { name: '演示新称呼' } });
    const reading = state.load(conversationId, [waiting]);
    finishWrite(json({ ...waiting, status: 'queued' }, false));
    await writing;
    finishRead(json(draft));
    await reading;
    expect(state.formRun.value?.status).toBe('queued');
    expect(state.editable.value).toBe(false);
    state.reset();
  });
  it('presents 422 as a validation error without resubmitting automatically', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.body ? new Response(null, { status: 422 }) : json(draft),
    );
    vi.stubGlobal('fetch', fetch);
    const { state } = setup();
    await state.load(conversationId, [waiting]);
    await state.resume({ action: 'update', fields: { contact: 'invalid' } });
    expect(state.error.value).toContain('校验');
    expect(fetch).toHaveBeenCalledTimes(2);
    state.reset();
  });
  it('keeps the paused form visible during an independent question and skips non-form runs', async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>(async () => json(draft));
    vi.stubGlobal('fetch', fetch);
    const { state } = setup(() => true);
    await state.load(conversationId, [
      { ...waiting, id: otherRunId, status: 'running', formDraftId: null },
      waiting,
    ]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]?.[0])).toContain(runId);
    expect(state.draft.value?.id).toBe(draftId);
    expect(state.editable.value).toBe(true);
    await state.resume({ action: 'confirm', confirmed: true });
    expect(fetch).toHaveBeenCalledOnce();
    state.reset();
  });
  it('preserves a failed confirmation request ID and sends an explicit confirmation payload', async () => {
    const requests: Record<string, unknown>[] = [];
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.body) return json(draft);
        requests.push(JSON.parse(String(init.body)));
        return ++attempts === 1
          ? new Response(null, { status: 503 })
          : json({ ...waiting, status: 'queued' }, true);
      }),
    );
    const { state, onAccepted } = setup();
    await state.load(conversationId, [waiting]);
    await state.resume({ action: 'confirm', confirmed: true });
    expect(state.error.value).toContain('保留原内容重试');
    await state.resume({ action: 'confirm', confirmed: true });
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({
      action: 'confirm',
      confirmed: true,
      expectedVersion: 1,
      interruptId: 'interrupt-1',
    });
    expect(onAccepted).toHaveBeenCalledOnce();
    state.reset();
  });
  it('does not confirm incomplete or non-consenting drafts', async () => {
    const fetch = vi.fn(async () =>
      json({
        ...draft,
        status: 'collecting',
        missing: ['consent'],
        fields: { ...draft.fields, consent: false },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const { state } = setup();
    await state.load(conversationId, [waiting]);
    await state.resume({ action: 'confirm', confirmed: true });
    expect(fetch).toHaveBeenCalledOnce();
    state.reset();
  });
  it('sends text updates without approval and changes the request ID when content changes', async () => {
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.body) return json(draft);
        requests.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 503 });
      }),
    );
    const { state } = setup();
    await state.load(conversationId, [waiting]);
    await state.resume({ action: 'update', text: '称呼改成甲' });
    await state.resume({ action: 'update', text: '称呼改成乙' });
    expect(requests[0]).toMatchObject({ action: 'update', text: '称呼改成甲' });
    expect(requests[0]).not.toHaveProperty('confirmed');
    expect(requests[0]?.requestId).not.toBe(requests[1]?.requestId);
    state.reset();
  });
  it('refreshes a stale version on 409 without automatically retrying confirmation', async () => {
    let reads = 0;
    let writes = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.body) {
          writes++;
          return new Response(null, { status: 409 });
        }
        if (!url.endsWith('/form')) return json({ ...waiting, interruptId: 'interrupt-2' });
        return json(++reads === 1 ? draft : { ...draft, version: 2 });
      }),
    );
    const { state, onAccepted } = setup();
    await state.load(conversationId, [waiting]);
    await state.resume({ action: 'confirm', confirmed: true });
    expect(state.draft.value?.version).toBe(2);
    expect(state.error.value).toContain('版本');
    expect(writes).toBe(1);
    expect(onAccepted).not.toHaveBeenCalled();
    state.reset();
  });
  it('ignores a late unauthorized form response after switching conversations', async () => {
    let release!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      ),
    );
    const { state, onUnauthorized } = setup();
    const pending = state.load(conversationId, [waiting]);
    await state.load(otherConversationId, []);
    release(new Response(null, { status: 401 }));
    await pending;
    expect(state.draft.value).toBeNull();
    expect(onUnauthorized).not.toHaveBeenCalled();
    state.reset();
  });
  it('shows a persisted receipt after reload and disables editing', async () => {
    const receipt = {
      id: otherRunId,
      draftId,
      reference: 'DEMO-123',
      submittedAt: timestamp,
      isDemo: true,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ...draft, status: 'submitted', receipt })),
    );
    const { state } = setup();
    await state.load(conversationId, [{ ...waiting, status: 'completed' }]);
    expect(state.draft.value?.receipt?.reference).toBe('DEMO-123');
    expect(state.editable.value).toBe(false);
    state.reset();
  });
});
