import { computed, ref, shallowRef } from 'vue';
import {
  workflowRunResponseSchema,
  workflowRunsResponseSchema,
  type WorkflowRun,
  type RunEvent,
} from '@gard/contracts';
import { createRunEventParser } from './runEvents.js';

class WorkflowRequestError extends Error {
  constructor(readonly status: number) {
    super(`Workflow request failed: ${status}`);
  }
}
const terminal = (run: WorkflowRun) => !['queued', 'running'].includes(run.status);
const terminalEventTypes = ['run.completed', 'run.failed', 'run.cancelled', 'run.waiting_input'];
const responseWaitMs = 15_000;

export function useWorkflow(options: {
  onUnauthorized(): void;
  onTerminal(): Promise<void | boolean>;
  onRuns?(runs: WorkflowRun[]): Promise<void>;
}) {
  const run = shallowRef<WorkflowRun | null>(null);
  const runs = shallowRef<WorkflowRun[]>([]);
  const events = shallowRef<RunEvent[]>([]);
  const partialAnswer = ref('');
  const answerKind = ref<'substantive' | 'no_evidence' | 'feedback'>();
  const responseWaitExpired = ref(false);
  const loading = ref(false);
  const checkingFollowUp = ref(false);
  const cancelling = ref(false);
  const retryingQuestion = ref(false);
  const error = ref('');
  const connection = ref<'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected'>(
    'idle',
  );
  const active = computed(() => !!(run.value && !terminal(run.value)));
  const busyForChanges = computed(
    () => loading.value || checkingFollowUp.value || retryingQuestion.value || active.value,
  );
  const busy = computed(
    () => retryingQuestion.value || (busyForChanges.value && !responseWaitExpired.value),
  );
  const canRetryQuestion = computed(
    () => run.value?.status === 'failed' && run.value.retryableQuestion === true,
  );
  const parkedForm = computed(() => runs.value.find((item) => item.retryableForm));
  let generation = 0;
  let lifecycle = new AbortController();
  let conversationId = '';
  let sourceMessageId: string | undefined;
  let pendingRetry:
    { runId: string; sequence: number; requestId: string; submittedAt: number } | undefined;
  let cursor = 0;
  let finalAnswerReceived = false;
  let liveRunId: string | undefined;
  let localDeadline: number | undefined;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;

  function valid(version: number) {
    return version === generation && !lifecycle.signal.aborted;
  }
  function clearAnswer() {
    partialAnswer.value = '';
    answerKind.value = undefined;
    finalAnswerReceived = false;
  }
  function reset() {
    generation += 1;
    lifecycle.abort();
    lifecycle = new AbortController();
    run.value = null;
    runs.value = [];
    events.value = [];
    clearAnswer();
    responseWaitExpired.value = false;
    clearTimeout(waitTimer);
    localDeadline = undefined;
    liveRunId = undefined;
    loading.value = false;
    checkingFollowUp.value = false;
    cancelling.value = false;
    retryingQuestion.value = false;
    error.value = '';
    connection.value = 'idle';
    conversationId = '';
    sourceMessageId = undefined;
    cursor = 0;
  }
  function armResponseWait(current: WorkflowRun | null, waiting: boolean) {
    clearTimeout(waitTimer);
    const deadline =
      localDeadline ??
      (current?.responseDeadlineAt ? Date.parse(current.responseDeadlineAt) : Infinity);
    const remaining = waiting ? deadline - Date.now() : Infinity;
    responseWaitExpired.value = remaining <= 0;
    if (Number.isFinite(remaining) && remaining > 0)
      waitTimer = setTimeout(() => (responseWaitExpired.value = true), remaining);
  }
  function setRun(current: WorkflowRun) {
    run.value = current;
    armResponseWait(
      current,
      !terminal(current) ||
        (!!sourceMessageId && current.userMessageId !== sourceMessageId) ||
        (current.id === liveRunId && current.status === 'completed' && !partialAnswer.value.trim()),
    );
  }
  function report(cause: unknown, version: number) {
    if (!valid(version)) return;
    if (cause instanceof WorkflowRequestError && cause.status === 401) {
      options.onUnauthorized();
      return;
    }
    error.value =
      cause instanceof WorkflowRequestError && cause.status === 404
        ? '此运行不存在或不属于当前身份。'
        : '运行状态暂时无法读取，请重试连接。后台任务不会因页面断线自动取消。';
  }
  async function json<T>(
    path: string,
    schema: { parse(value: unknown): T },
    signal: AbortSignal,
    body?: object,
  ) {
    const response = await fetch(path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      credentials: 'same-origin',
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    if (!response.ok) throw new WorkflowRequestError(response.status);
    return schema.parse(await response.json());
  }
  async function refreshTerminal(version: number) {
    if (!valid(version)) return;
    const previous = run.value;
    let followUp: WorkflowRun | undefined;
    let refetched = false;
    if (previous && sourceMessageId && previous.userMessageId !== sourceMessageId) {
      checkingFollowUp.value = true;
      try {
        const result = await json(
          `/api/conversations/${conversationId}/runs`,
          workflowRunsResponseSchema,
          lifecycle.signal,
        );
        if (!valid(version)) return;
        runs.value = result.data;
        refetched = true;
        followUp = result.data.find((item) => item.userMessageId === sourceMessageId);
      } catch (cause) {
        report(cause, version);
      }
    }
    if (!valid(version)) return;
    connection.value = 'idle';
    if (
      previous?.status === 'cancelled' ||
      (previous?.status === 'failed' && previous.errorCode !== 'RUN_TIMEOUT')
    )
      clearAnswer();
    if (previous && !refetched)
      runs.value = [previous, ...runs.value.filter((item) => item.id !== previous.id)];
    if (followUp) {
      cursor = 0;
      events.value = [];
      clearAnswer();
      setRun(followUp);
    }
    try {
      const persisted = await options.onTerminal();
      if (!valid(version)) return;
      if (!followUp) {
        armResponseWait(previous, false);
        if (persisted !== false && previous?.errorCode !== 'RUN_TIMEOUT') partialAnswer.value = '';
      }
      await options.onRuns?.(runs.value);
      if (valid(version) && followUp && !terminal(followUp)) void follow(version);
    } finally {
      if (valid(version)) checkingFollowUp.value = false;
    }
  }
  async function delay(ms: number, signal: AbortSignal) {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }
  function showEvent(event: RunEvent) {
    if (event.type === 'run.started') {
      events.value = [];
      clearAnswer();
    }
    events.value = [...events.value, event].slice(-80);
    if (event.type === 'answer.preview') {
      if (finalAnswerReceived) return;
      partialAnswer.value = event.message ?? '';
      answerKind.value = 'substantive';
    } else if (
      event.type === 'answer.delta' ||
      event.type === 'answer.no_evidence' ||
      event.type === 'answer.feedback'
    ) {
      finalAnswerReceived = true;
      partialAnswer.value = event.message ?? '';
      answerKind.value =
        event.type === 'answer.no_evidence'
          ? 'no_evidence'
          : event.type === 'answer.feedback'
            ? 'feedback'
            : 'substantive';
    }
  }
  async function consume(
    id: string,
    version: number,
    signal: AbortSignal,
    replayThroughSeq: number,
    includeTerminal = false,
  ) {
    const connectionController = new AbortController();
    const streamSignal = AbortSignal.any([signal, connectionController.signal]);
    let idleTimer: ReturnType<typeof setTimeout>;
    const touch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => connectionController.abort(), 45000);
    };
    touch();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(`/api/runs/${id}/events?after=${cursor}`, {
        credentials: 'same-origin',
        signal: streamSignal,
        headers: { Accept: 'text/event-stream' },
      });
      if (!response.ok) throw new WorkflowRequestError(response.status);
      if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body)
        throw new Error('Invalid event response');
      if (!valid(version)) return;
      connection.value = 'connected';
      error.value = '';
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createRunEventParser(id, cursor);
      const replay: RunEvent[] = [];
      while (valid(version)) {
        const result = await reader.read();
        if (result.done) break;
        touch();
        const incoming = parser.push(decoder.decode(result.value, { stream: true }));
        if (!valid(version)) return;
        for (const event of incoming) {
          const endsAttempt = terminalEventTypes.includes(event.type);
          // Buffer through the active status snapshot so an older attempt never flashes
          // on screen while its terminal event is still coming over a separate chunk.
          if (event.seq <= replayThroughSeq) {
            const isOldTerminal =
              endsAttempt && !(includeTerminal && event.seq === replayThroughSeq);
            if (isOldTerminal || event.type === 'run.started') replay.length = 0;
            if (!isOldTerminal) replay.push(event);
            if (isOldTerminal) {
              events.value = [];
              clearAnswer();
            }
            if (event.seq === replayThroughSeq) {
              replay.forEach(showEvent);
              cursor = event.seq;
              if (includeTerminal) return;
            }
            continue;
          }
          cursor = event.seq;
          showEvent(event);
          if (endsAttempt) return;
        }
      }
    } finally {
      clearTimeout(idleTimer!);
      connectionController.abort();
      await reader?.cancel().catch(() => undefined);
    }
  }
  async function finishRun(current: WorkflowRun, version: number, signal: AbortSignal) {
    if (
      cursor < current.lastEventSequence &&
      (current.errorCode === 'RUN_TIMEOUT' ||
        (current.id === liveRunId && current.status === 'completed'))
    ) {
      try {
        const replaySignal = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
        await consume(current.id, version, replaySignal, current.lastEventSequence, true);
      } catch (cause) {
        if (cause instanceof WorkflowRequestError && cause.status === 401) report(cause, version);
      }
    }
    await refreshTerminal(version);
  }
  async function follow(version: number) {
    const id = run.value?.id;
    if (!id || !valid(version)) return;
    const signal = lifecycle.signal;
    for (let attempt = 0; attempt <= 5 && valid(version); attempt++) {
      if (attempt) {
        connection.value = 'reconnecting';
        await delay(Math.min(1000 * 2 ** (attempt - 1), 10000), signal);
        if (!valid(version)) return;
      }
      try {
        const status = await json(`/api/runs/${id}`, workflowRunResponseSchema, signal);
        if (!valid(version)) return;
        setRun(status.data);
        if (terminal(status.data)) {
          await finishRun(status.data, version, signal);
          return;
        }
        connection.value = attempt ? 'reconnecting' : 'connecting';
        await consume(id, version, signal, status.data.lastEventSequence);
        if (!valid(version)) return;
        const latest = await json(`/api/runs/${id}`, workflowRunResponseSchema, signal);
        if (!valid(version)) return;
        setRun(latest.data);
        if (terminal(latest.data)) {
          await finishRun(latest.data, version, signal);
          return;
        }
      } catch (cause) {
        if (!valid(version)) return;
        report(cause, version);
        if (cause instanceof WorkflowRequestError && [401, 404].includes(cause.status)) break;
      }
    }
    if (valid(version)) {
      connection.value = 'disconnected';
      error.value ||= '事件连接已断开，请点击重新连接查看最新状态。';
    }
  }
  async function load(
    id: string,
    preferredRunId?: string,
    messageId?: string,
    afterSequence = 0,
    submittedAt?: number,
  ) {
    reset();
    conversationId = id;
    sourceMessageId = messageId;
    localDeadline = submittedAt === undefined ? undefined : submittedAt + responseWaitMs;
    const version = generation;
    const signal = lifecycle.signal;
    loading.value = true;
    armResponseWait(null, true);
    try {
      const result = await json(
        `/api/conversations/${id}/runs`,
        workflowRunsResponseSchema,
        signal,
      );
      if (!valid(version)) return;
      runs.value = result.data;
      const latestAnswer = result.data.find((item) => item.status !== 'waiting_input');
      const selected =
        result.data.find((item) => !terminal(item)) ??
        result.data.find((item) => item.userMessageId === sourceMessageId) ??
        result.data.find((item) => item.id === preferredRunId) ??
        (latestAnswer?.retryableQuestion ? latestAnswer : undefined) ??
        result.data[0] ??
        null;
      if (selected) {
        setRun(selected);
        if (selected.id === preferredRunId) cursor = afterSequence;
        if (terminal(selected)) {
          loading.value = false;
          await finishRun(selected, version, signal);
        } else {
          void follow(version);
          await options.onRuns?.(runs.value);
        }
      }
    } catch (cause) {
      report(cause, version);
    } finally {
      if (valid(version)) loading.value = false;
    }
  }
  function trackAccepted(
    id: string,
    runId: string,
    messageId: string,
    submittedAt: number,
    live = true,
  ) {
    const knownRuns = runs.value;
    reset();
    conversationId = id;
    sourceMessageId = messageId;
    localDeadline = submittedAt + responseWaitMs;
    liveRunId = live ? runId : undefined;
    runs.value = knownRuns;
    const submitted = new Date(submittedAt).toISOString();
    setRun({
      id: runId,
      conversationId: id,
      userMessageId: messageId,
      status: 'queued',
      createdAt: submitted,
      updatedAt: submitted,
      lastEventSequence: 0,
      errorCode: null,
      errorMessage: null,
      interruptId: null,
    });
    void follow(generation);
  }
  async function reconnect() {
    if (!conversationId) return;
    if (run.value && !terminal(run.value)) {
      lifecycle.abort();
      lifecycle = new AbortController();
      error.value = '';
      void follow(++generation);
      return;
    }
    await load(conversationId, run.value?.id, sourceMessageId);
  }
  async function retryQuestion() {
    if (run.value && canRetryQuestion.value) await retry(run.value, 'question');
  }
  async function retryForm() {
    if (parkedForm.value) await retry(parkedForm.value, 'form');
  }
  async function retry(target: WorkflowRun, kind: 'question' | 'form') {
    if (busyForChanges.value || cancelling.value) return;
    const version = generation;
    const id = target.id;
    const afterSequence = target.lastEventSequence;
    if (pendingRetry?.runId !== id || pendingRetry.sequence !== afterSequence)
      pendingRetry = {
        runId: id,
        sequence: afterSequence,
        requestId: crypto.randomUUID(),
        submittedAt: Date.now(),
      };
    const pending = pendingRetry;
    retryingQuestion.value = true;
    error.value = '';
    try {
      await json(`/api/runs/${id}/retry-${kind}`, workflowRunResponseSchema, lifecycle.signal, {
        requestId: pending.requestId,
        ...(kind === 'form' && { expectedSequence: afterSequence }),
      });
      if (pendingRetry === pending) pendingRetry = undefined;
      if (valid(version))
        await load(
          conversationId,
          id,
          kind === 'form' ? (target.formResumeMessageId ?? undefined) : sourceMessageId,
          afterSequence,
          pending.submittedAt,
        );
    } catch (cause) {
      if (!valid(version)) return;
      if (cause instanceof WorkflowRequestError && cause.status === 401) report(cause, version);
      else
        error.value =
          kind === 'form'
            ? '预约恢复请求未完成，可以再次重试或重新连接。'
            : '问答重试请求未完成，可以再次重试或重新连接。';
    } finally {
      if (valid(version)) retryingQuestion.value = false;
    }
  }
  async function cancelRun() {
    if (run.value && ['queued', 'running', 'waiting_input'].includes(run.value.status))
      await cancel(run.value.id);
  }
  async function cancelParkedForm() {
    if (parkedForm.value && !busyForChanges.value)
      await cancel(parkedForm.value.id, parkedForm.value.lastEventSequence);
  }
  async function cancel(id: string, expectedFormSequence?: number) {
    if (cancelling.value) return;
    const version = generation;
    cancelling.value = true;
    try {
      const result = await json(
        `/api/runs/${id}/cancel`,
        workflowRunResponseSchema,
        lifecycle.signal,
        expectedFormSequence === undefined ? {} : { expectedFormSequence },
      );
      if (!valid(version)) return;
      setRun(result.data);
      error.value = '';
      if (terminal(result.data)) {
        cancelling.value = false;
        lifecycle.abort();
        lifecycle = new AbortController();
        generation += 1;
        await refreshTerminal(generation);
      }
    } catch (cause) {
      report(cause, version);
    } finally {
      if (valid(version)) cancelling.value = false;
    }
  }
  return {
    run,
    runs,
    events,
    partialAnswer,
    answerKind,
    responseWaitExpired,
    loading,
    cancelling,
    retryingQuestion,
    canRetryQuestion,
    error,
    connection,
    active,
    busy,
    busyForChanges,
    load,
    trackAccepted,
    reset,
    reconnect,
    cancelRun,
    retryQuestion,
    parkedForm,
    retryForm,
    cancelParkedForm,
  };
}
