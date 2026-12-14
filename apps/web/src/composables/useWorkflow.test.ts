import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowRun } from '@gard/contracts';
import { useWorkflow } from './useWorkflow.js';

const conversationA = '857a9b9c-849c-48dc-af02-e1094ba56bf2';
const conversationB = '93d49f78-51e7-4077-88c3-73053f112351';
const runId = 'c80de3f1-57be-400b-bbda-69369a5769b3';
const nextRunId = '9508699a-a18b-4131-8d15-10d718cbea32';
const messageId = 'a93dcf07-466c-408e-8e23-684f57d516ad';
const mixedMessageId = 'c6541ca7-7afd-4bc6-8bb0-bde58df54d07';
const timestamp = '2026-11-27T00:00:00Z';
function run(status: WorkflowRun['status'], id = runId): WorkflowRun {
  return {
    id,
    conversationId: conversationA,
    userMessageId: id === runId ? messageId : mixedMessageId,
    status,
    createdAt: timestamp,
    updatedAt: timestamp,
    errorCode: null,
    errorMessage: null,
    lastEventSequence: 0,
    interruptId: null,
  };
}
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
function data(id: string, type: string, seq: number, message: string | null = null) {
  return {
    id: 'a62c81ad-09fb-4df3-aae1-87bbfa399068',
    runId: id,
    userMessageId: id === runId ? messageId : mixedMessageId,
    taskId: null,
    createdAt: timestamp,
    seq,
    type,
    message,
  };
}
function frame(
  id: string,
  type: string,
  seq: number,
  conversationSeq: number,
  message: string | null = null,
) {
  return `id: ${conversationSeq}\nevent: run-event\ndata: ${JSON.stringify({ ...data(id, type, seq, message), conversationSeq })}\n\n`;
}
function eventStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (value) => (controller = value) });
  return {
    response: new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    send: (payload: string) => controller.enqueue(new TextEncoder().encode(payload)),
    close: () => controller.close(),
  };
}
const idle = 'event: idle\ndata: {}\n\n';
const setup = () => useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('conversation event lifecycle', () => {
  it('receives ordered answers for a waiting form while a separate question remains active', async () => {
    const stream = eventStream();
    const parked = run('waiting_input');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/runs'))
          return json({ data: [run('running', nextRunId), parked], eventCursor: 50, previews: [] });
        if (url.includes('/events')) return stream.response;
        return json({
          data: {
            ...parked,
            retryableQuestion: true,
            retryableTasks: [{ taskId: 'B', question: '参拍材料' }],
          },
        });
      }),
    );
    const refreshChoices = vi.fn();
    const state = useWorkflow({
      onUnauthorized: vi.fn(),
      onTerminal: vi.fn(async () => {}),
      onWaitingPreview: refreshChoices,
    });
    await state.load(conversationA);
    stream.send(frame(runId, 'answer.preview', 8, 51, '请继续填写；参拍材料查询暂不可用。') + idle);
    await vi.waitFor(() => expect(state.waitingPreviews.value[runId]).toContain('参拍材料'));
    expect(refreshChoices).toHaveBeenCalledOnce();
    expect(state.run.value?.id).toBe(nextRunId);
    expect(state.partialAnswer.value).toBe('');
    expect(state.runs.value.find((item) => item.id === runId)?.retryableTasks?.[0]?.taskId).toBe(
      'B',
    );
    state.reset();
  });
  it('starts from the snapshot when active, reuses a stream after a run ends, and reconnects only on input after idle', async () => {
    const opening = eventStream();
    const reopened = eventStream();
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/runs'))
        return json({ data: [run('running')], eventCursor: 9, previews: [] });
      if (url.endsWith('after=9')) return opening.response;
      if (url.endsWith('after=12')) return reopened.response;
      return json({ data: run('completed', url.endsWith(nextRunId) ? nextRunId : runId) });
    });
    vi.stubGlobal('fetch', fetch);
    const state = setup();
    await state.load(conversationA);
    await vi.waitFor(() => expect(state.connection.value).toBe('connected'));
    opening.send(frame(runId, 'run.completed', 4, 10));
    await vi.waitFor(() => expect(state.run.value?.status).toBe('completed'));
    expect(state.connection.value).toBe('connected');
    state.beginAction();
    state.trackAccepted(conversationA, nextRunId, mixedMessageId, Date.now());
    expect(fetch.mock.calls.filter(([url]) => url.includes('/events'))).toHaveLength(1);
    opening.send(
      frame(nextRunId, 'answer.preview', 1, 11, '新回答') +
        frame(nextRunId, 'run.completed', 2, 12),
    );
    // Return the finished question, then let the server retire the idle connection.
    opening.send(idle);
    await vi.waitFor(() => expect(state.connection.value).toBe('idle'));
    expect(fetch.mock.calls.filter(([url]) => url.includes('/events'))).toHaveLength(1);
    state.beginAction();
    await vi.waitFor(() => expect(state.connection.value).toBe('connected'));
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(
      `/api/conversations/${conversationA}/events?after=12`,
    );
    state.reset();
  });
  it('resumes after A paused and before the first full B frame without knowing B or repeating a POST', async () => {
    const original = eventStream();
    const restored = eventStream();
    const requests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requests.push(url);
        if (url.endsWith('/runs'))
          return json({ data: [run('running')], eventCursor: 40, previews: [] });
        if (url.endsWith('after=40')) return original.response;
        if (url.endsWith('after=41')) return restored.response;
        return json({
          data: url.endsWith(nextRunId) ? run('completed', nextRunId) : run('waiting_input'),
        });
      }),
    );
    const onTerminal = vi.fn(async () => false);
    const state = useWorkflow({ onTerminal, onUnauthorized: vi.fn() });
    await state.load(conversationA);
    const bStart = frame(nextRunId, 'run.started', 1, 42);
    original.send(frame(runId, 'run.waiting_input', 9, 41) + bStart.slice(0, -4));
    original.close();
    await vi.waitFor(
      () => expect(requests).toContain(`/api/conversations/${conversationA}/events?after=41`),
      { timeout: 3000 },
    );
    restored.send(
      bStart +
        frame(nextRunId, 'answer.delta', 2, 43, '保证金将在七个工作日内退还。') +
        frame(nextRunId, 'run.completed', 3, 44) +
        idle,
    );
    await vi.waitFor(() => expect(state.run.value?.status).toBe('completed'));
    expect(state.run.value?.id).toBe(nextRunId);
    expect(state.partialAnswer.value).toBe('保证金将在七个工作日内退还。');
    expect(state.events.value.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(state.runs.value.find((item) => item.id === runId)?.status).toBe('waiting_input');
    expect(requests.filter((url) => url.endsWith('/runs'))).toHaveLength(1);
    expect(onTerminal).toHaveBeenCalledTimes(2);
    state.reset();
  });
  it('loads only the current preview on refresh and opens no stream for a parked run', async () => {
    const timedOut = { ...run('failed'), errorCode: 'RUN_TIMEOUT' };
    const preview = data(runId, 'answer.preview', 4, '本次可信内容');
    const fetch = vi.fn(async () =>
      json({ data: [timedOut], eventCursor: 51, previews: [preview] }),
    );
    vi.stubGlobal('fetch', fetch);
    const state = setup();
    await state.load(conversationA);
    expect(state.partialAnswer.value).toBe('本次可信内容');
    expect(state.events.value.map((item) => item.seq)).toEqual([4]);
    expect(state.connection.value).toBe('idle');
    expect(fetch).toHaveBeenCalledOnce();
    state.reset();
  });
  it('ignores a stale snapshot and auth errors from a conversation that was left', async () => {
    let release!: (r: Response) => void;
    const old = new Promise<Response>((resolve) => (release = resolve));
    const snapshot = {
      data: [{ ...run('waiting_input'), conversationId: conversationB }],
      eventCursor: 9,
      previews: [],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.includes(conversationA) ? old : json(snapshot))),
    );
    const unauthorized = vi.fn();
    const state = useWorkflow({ onUnauthorized: unauthorized, onTerminal: vi.fn(async () => {}) });
    const first = state.load(conversationA);
    await state.load(conversationB);
    release(new Response(null, { status: 401 }));
    await first;
    expect(unauthorized).not.toHaveBeenCalled();
    expect(state.run.value?.conversationId).toBe(conversationB);
    state.reset();
  });
  it('keeps the retry request id and resumes at the conversation cursor, not the failed run sequence', async () => {
    const failed = { ...run('failed', nextRunId), lastEventSequence: 4, retryableQuestion: true };
    const requests: unknown[] = [];
    const stream = eventStream();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/runs'))
        return json({ data: [run('waiting_input'), failed], eventCursor: 22, previews: [] });
      if (url.includes('/events')) return stream.response;
      if (url.endsWith('/retry-question')) {
        requests.push(JSON.parse(String(init?.body)));
        if (requests.length === 1) throw new TypeError('Temporary failure');
        return json({ data: run('queued', nextRunId) });
      }
      return json({ data: run('completed', nextRunId) });
    });
    vi.stubGlobal('fetch', fetch);
    const state = setup();
    await state.load(conversationA);
    expect(state.canRetryQuestion.value).toBe(true);
    await state.retryQuestion();
    expect(state.error.value).toContain('问答重试请求未完成');
    await state.retryQuestion();
    expect(requests[0]).toEqual(requests[1]);
    expect(fetch.mock.calls.filter(([url]) => url.includes('/events')).map(([url]) => url)).toEqual(
      [`/api/conversations/${conversationA}/events?after=22`],
    );
    stream.send(frame(nextRunId, 'run.completed', 5, 23));
    await vi.waitFor(() => expect(state.run.value?.status).toBe('completed'));
    state.reset();
  });
  it('retries the parked form using its saved run sequence rather than the conversation cursor', async () => {
    const draft = {
      ...run('failed'),
      retryableForm: true,
      lastEventSequence: 7,
      formResumeMessageId: mixedMessageId,
    };
    const requests: unknown[] = [];
    const stream = eventStream();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/runs'))
          return json({
            data: [draft, run('completed', nextRunId)],
            eventCursor: 19,
            previews: [],
          });
        if (url.includes('/events')) return stream.response;
        requests.push(JSON.parse(String(init?.body)));
        return json({ data: run('queued') });
      }),
    );
    const state = setup();
    await state.load(conversationA, nextRunId);
    await state.retryForm();
    expect(requests).toEqual([{ requestId: expect.any(String), expectedSequence: 7 }]);
    expect(state.run.value?.id).toBe(runId);
    state.reset();
  });
  it('applies the submit-time deadline and preserves late validated answers', async () => {
    vi.useFakeTimers();
    const stream = eventStream();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/runs') ? json({ data: [], eventCursor: 0, previews: [] }) : stream.response,
      ),
    );
    const state = setup();
    await state.load(conversationA);
    state.beginAction();
    state.trackAccepted(conversationA, runId, messageId, Date.now() - 10000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(state.busy.value).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.responseWaitExpired.value).toBe(true);
    expect(state.busy.value).toBe(false);
    stream.send(
      frame(runId, 'answer.delta', 1, 1, '已核验的完整回答') +
        frame(runId, 'answer.preview', 2, 2, '迟到的预览'),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(state.partialAnswer.value).toBe('已核验的完整回答');
    state.reset();
  });
  it('handles authorization failure while opening the selected conversation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    const onUnauthorized = vi.fn();
    const state = useWorkflow({ onUnauthorized, onTerminal: vi.fn(async () => {}) });
    await state.load(conversationA);
    expect(onUnauthorized).toHaveBeenCalledOnce();
    state.reset();
  });
});
