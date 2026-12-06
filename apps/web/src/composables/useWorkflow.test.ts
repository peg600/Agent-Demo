import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowRun } from '@gard/contracts';
import { useWorkflow } from './useWorkflow.js';

const conversationA = '857a9b9c-849c-48dc-af02-e1094ba56bf2';
const conversationB = '93d49f78-51e7-4077-88c3-73053f112351';
const runId = 'c80de3f1-57be-400b-bbda-69369a5769b3';
const nextRunId = '9508699a-a18b-4131-8d15-10d718cbea32';
const mixedMessageId = 'c6541ca7-7afd-4bc6-8bb0-bde58df54d07';
function run(conversationId: string, status: WorkflowRun['status']): WorkflowRun {
  return {
    id: runId,
    conversationId,
    userMessageId: 'a93dcf07-466c-408e-8e23-684f57d516ad',
    status,
    createdAt: '2026-11-27T00:00:00Z',
    updatedAt: '2026-11-27T00:00:00Z',
    errorCode: null,
    errorMessage: null,
    lastEventSequence: 0,
    interruptId: null,
  };
}
const json = (data: unknown) =>
  new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } });
function frame(id: string, type: string, seq: number, message: string | null = null) {
  const data = {
    id: 'a62c81ad-09fb-4df3-aae1-87bbfa399068',
    runId: id,
    taskId: null,
    createdAt: '2026-11-27T00:00:00Z',
    seq,
    type,
    message,
  };
  return `id: ${seq}\nevent: run-event\ndata: ${JSON.stringify(data)}\n\n`;
}
function streamEvent(id: string, type: string, seq: number, message: string | null = null) {
  return new Response(frame(id, type, seq, message), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
function eventStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (value) => (controller = value) });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    send(type: string, seq: number, message?: string) {
      controller.enqueue(encoder.encode(frame(runId, type, seq, message)));
    },
    close() {
      controller.close();
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

describe('workflow lifecycle without external services', () => {
  it('pauses without blocking independent questions and reports the waiting run', async () => {
    const waiting = { ...run(conversationA, 'waiting_input'), interruptId: 'interrupt-1' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json([waiting])),
    );
    const onRuns = vi.fn(async () => {});
    const state = useWorkflow({
      onUnauthorized: vi.fn(),
      onTerminal: vi.fn(async () => {}),
      onRuns,
    });
    await state.load(conversationA);
    expect(state.busy.value).toBe(false);
    expect(state.connection.value).toBe('idle');
    expect(onRuns).toHaveBeenCalledWith([waiting]);
    state.reset();
  });
  it.each(['queued', 'failed'] as const)(
    'discovers a %s follow-up by the original message after the form pauses',
    async (followUpStatus) => {
      const running = run(conversationA, 'running');
      const waiting = { ...running, status: 'waiting_input', interruptId: 'interrupt-1' };
      const followUp = {
        ...run(conversationA, followUpStatus),
        id: nextRunId,
        userMessageId: mixedMessageId,
      };
      let listRequests = 0;
      let formRequests = 0;
      const fetch = vi.fn(async (url: string) => {
        if (url.includes('/conversations/'))
          return json(++listRequests === 1 ? [running] : [waiting, followUp]);
        if (url.includes('/events')) return streamEvent(runId, 'run.waiting_input', 1);
        if (url.includes(runId)) return json(++formRequests === 1 ? running : waiting);
        return json({ ...followUp, status: 'completed' });
      });
      vi.stubGlobal('fetch', fetch);
      const onTerminal = vi.fn(async () => {});
      const onRuns = vi.fn(async () => {});
      const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal, onRuns });
      await state.load(conversationA, runId, mixedMessageId);
      await vi.waitFor(() => expect(state.run.value?.id).toBe(nextRunId));
      expect(onRuns).toHaveBeenCalledWith([waiting, followUp]);
      if (followUpStatus === 'queued') {
        await vi.waitFor(() => expect(state.run.value?.status).toBe('completed'));
        expect(fetch.mock.calls.some(([url]) => url === `/api/runs/${nextRunId}`)).toBe(true);
      } else {
        expect(state.run.value?.status).toBe('failed');
      }
      expect(listRequests).toBe(2);
      state.reset();
    },
  );
  it('retries only the failed question and follows its new events after the previous attempt', async () => {
    const failed = {
      ...run(conversationA, 'failed'),
      id: nextRunId,
      userMessageId: mixedMessageId,
      retryableQuestion: true,
      lastEventSequence: 4,
    };
    const paused = { ...run(conversationA, 'waiting_input'), interruptId: 'interrupt-1' };
    const retries: unknown[] = [];
    let current: WorkflowRun = failed;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/retry-question')) {
        retries.push(JSON.parse(String(init?.body)));
        if (retries.length === 1) throw new TypeError('Network interrupted');
        current = { ...failed, status: 'running', retryableQuestion: false };
        return json(current);
      }
      if (url.endsWith('/runs')) return json([paused, current]);
      if (url.includes('/events')) {
        current = { ...current, status: 'completed', lastEventSequence: 5 };
        return streamEvent(nextRunId, 'run.completed', 5);
      }
      return json(current);
    });
    vi.stubGlobal('fetch', fetch);
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
    await state.load(conversationA);
    expect(state.run.value?.id).toBe(nextRunId);
    expect(state.canRetryQuestion.value).toBe(true);
    await state.retryQuestion();
    expect(state.error.value).toContain('问答重试请求未完成');
    await state.retryQuestion();
    expect(retries).toHaveLength(2);
    expect(retries[1]).toEqual(retries[0]);
    await vi.waitFor(() => expect(state.run.value?.status).toBe('completed'));
    expect(fetch.mock.calls.some(([url]) => url === `/api/runs/${nextRunId}/events?after=4`)).toBe(
      true,
    );
    state.reset();
  });
  it('exposes a parked draft even when another answer is selected and retries only its saved operation', async () => {
    const draft = {
      ...run(conversationA, 'failed'),
      retryableForm: true,
      lastEventSequence: 7,
      formResumeMessageId: mixedMessageId,
    };
    const answer = { ...run(conversationA, 'completed'), id: nextRunId };
    const waiting = { ...draft, status: 'waiting_input' as const, retryableForm: false };
    const followUp = { ...answer, id: conversationB, userMessageId: mixedMessageId };
    let resumed = false;
    const requests: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/runs'))
          return json(resumed ? [waiting, followUp, answer] : [draft, answer]);
        if (url.endsWith('/retry-form')) {
          requests.push(JSON.parse(String(init?.body)));
          resumed = true;
          return json(waiting);
        }
        return json(answer);
      }),
    );
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
    await state.load(conversationA, answer.id);
    expect(state.run.value?.id).toBe(answer.id);
    expect(state.parkedForm.value?.id).toBe(draft.id);
    await state.retryForm();
    expect(requests).toEqual([{ requestId: expect.any(String), expectedSequence: 7 }]);
    expect(state.run.value?.id).toBe(followUp.id);
    expect(state.parkedForm.value).toBeUndefined();
    state.reset();
  });
  it('ignores a late result from a previously selected conversation', async () => {
    let release!: (value: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.includes(conversationA)
          ? new Promise<Response>((resolve) => {
              release = resolve;
            })
          : Promise.resolve(json([run(conversationB, 'completed')])),
      ),
    );
    const onTerminal = vi.fn(async () => {});
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal });
    const pending = state.load(conversationA);
    await state.load(conversationB);
    release(json([run(conversationA, 'failed')]));
    await pending;
    expect(state.run.value?.conversationId).toBe(conversationB);
    expect(onTerminal).toHaveBeenCalledTimes(1);
    state.reset();
  });
  it('does not invalidate the new page identity for a stale stream 401', async () => {
    let release!: (value: Response) => void;
    const started = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/events')) {
          started();
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        }
        return Promise.resolve(
          json(
            url.includes('/conversations/')
              ? [run(conversationA, 'running')]
              : run(conversationA, 'running'),
          ),
        );
      }),
    );
    const onUnauthorized = vi.fn();
    const state = useWorkflow({ onUnauthorized, onTerminal: vi.fn(async () => {}) });
    await state.load(conversationA);
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    state.reset();
    release(new Response(null, { status: 401 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(state.run.value).toBeNull();
  });
  it('finishes a streamed answer by refreshing persisted history once', async () => {
    let statusRequests = 0;
    const events = [
      { seq: 1, type: 'answer.delta', message: '演示回答' },
      { seq: 2, type: 'run.completed', message: null },
    ]
      .map(
        (event) =>
          `id: ${event.seq}\nevent: run-event\ndata: ${JSON.stringify({ id: 'a62c81ad-09fb-4df3-aae1-87bbfa399068', runId, taskId: null, createdAt: '2026-11-27T00:00:00Z', ...event })}\n\n`,
      )
      .join('');
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.includes('/events'))
          return Promise.resolve(
            new Response(events, { headers: { 'Content-Type': 'text/event-stream' } }),
          );
        if (url.includes('/conversations/'))
          return Promise.resolve(json([run(conversationA, 'running')]));
        statusRequests += 1;
        return Promise.resolve(
          json(run(conversationA, statusRequests === 1 ? 'running' : 'completed')),
        );
      }),
    );
    const onTerminal = vi.fn(async () => {});
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal });
    await state.load(conversationA);
    await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledOnce());
    expect(state.busy.value).toBe(false);
    expect(state.events.value.map((event) => event.seq)).toEqual([1, 2]);
    expect(state.partialAnswer.value).toBe('');
    expect(state.connection.value).toBe('idle');
    state.reset();
  });
  it('replays only the current attempt and replaces snapshots with the authoritative final answer', async () => {
    const stream = eventStream();
    const running = { ...run(conversationA, 'running'), lastEventSequence: 3 };
    const fetch = vi.fn(async (url: string) =>
      url.includes('/events') ? stream.response : json(running),
    );
    vi.stubGlobal('fetch', fetch);
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
    state.trackAccepted(conversationA, runId, running.userMessageId, Date.now());
    try {
      await vi.waitFor(() => expect(state.connection.value).toBe('connected'));
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `/api/runs/${runId}`,
        `/api/runs/${runId}/events?after=0`,
      ]);
      stream.send('answer.preview', 1, '上次回答');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.partialAnswer.value).toBe('');
      stream.send('run.failed', 2);
      stream.send('run.started', 3);
      stream.send('answer.preview', 4, '本次回答一');
      await vi.waitFor(() => expect(state.partialAnswer.value).toBe('本次回答一'));
      stream.send('answer.preview', 5, '本次回答二');
      await vi.waitFor(() => expect(state.partialAnswer.value).toBe('本次回答二'));
      stream.send('answer.delta', 6, '最终回答');
      stream.send('answer.preview', 7, '迟到的预览');
      await vi.waitFor(() => expect(state.events.value.at(-1)?.seq).toBe(7));
      expect(state.partialAnswer.value).toBe('最终回答');
    } finally {
      state.reset();
      stream.close();
    }
  });
  it('stops waiting 15 seconds from the original submit and can show a late result', async () => {
    vi.useFakeTimers();
    const stream = eventStream();
    const running = {
      ...run(conversationA, 'running'),
      responseDeadlineAt: '2026-11-27T00:00:00Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url.includes('/events') ? stream.response : json(running))),
    );
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
    state.trackAccepted(conversationA, runId, running.userMessageId, Date.now() - 10_000);
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(state.busy.value).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.responseWaitExpired.value).toBe(true);
      expect(state.busy.value).toBe(false);
      expect(state.run.value?.status).toBe('running');
      stream.send('answer.preview', 1, '已核验的迟到片段');
      await vi.advanceTimersByTimeAsync(0);
      expect(state.partialAnswer.value).toBe('已核验的迟到片段');
    } finally {
      state.reset();
      stream.close();
      vi.useRealTimers();
    }
  });
  it('ends the accepted mixed-turn wait even if discovering its run list stalls', async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>((resolve) => (release = resolve))),
    );
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
    const pending = state.load(conversationA, runId, mixedMessageId, 0, Date.now() - 5_000);
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(state.run.value).toBeNull();
      expect(state.busy.value).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.responseWaitExpired.value).toBe(true);
      expect(state.busy.value).toBe(false);
      expect(state.busyForChanges.value).toBe(true);
    } finally {
      state.reset();
      release(json([]));
      await pending;
      vi.useRealTimers();
    }
  });
  it('reads the disposition of a live answer when status completes before SSE opens', async () => {
    const completed = { ...run(conversationA, 'completed'), lastEventSequence: 2 };
    const replay =
      frame(runId, 'answer.feedback', 1, '请补充拍卖会名称') + frame(runId, 'run.completed', 2);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/events')
          ? new Response(replay, { headers: { 'Content-Type': 'text/event-stream' } })
          : json(completed),
      ),
    );
    const onTerminal = vi.fn(async () => {});
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal });
    state.trackAccepted(conversationA, runId, completed.userMessageId, Date.now());
    await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledOnce());
    expect(state.answerKind.value).toBe('feedback');
    expect(state.events.value.map((event) => event.type)).toEqual([
      'answer.feedback',
      'run.completed',
    ]);
    state.reset();
  });
  it('recovers only the timed-out attempt’s approved preview on page refresh', async () => {
    const timedOut = {
      ...run(conversationA, 'failed'),
      errorCode: 'RUN_TIMEOUT',
      lastEventSequence: 5,
    };
    const replay = [
      frame(runId, 'answer.preview', 1, '已结束的旧尝试'),
      frame(runId, 'run.failed', 2),
      frame(runId, 'run.started', 3),
      frame(runId, 'answer.preview', 4, '本次可信内容'),
      frame(runId, 'run.failed', 5),
    ].join('');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/events')
          ? new Response(replay, { headers: { 'Content-Type': 'text/event-stream' } })
          : json([timedOut]),
      ),
    );
    const state = useWorkflow({ onUnauthorized: vi.fn(), onTerminal: vi.fn(async () => {}) });
    await state.load(conversationA);
    expect(state.partialAnswer.value).toBe('本次可信内容');
    expect(state.events.value.map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(state.busy.value).toBe(false);
    state.reset();
  });
  it('surfaces a current 401 for explicit identity recovery', async () => {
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
