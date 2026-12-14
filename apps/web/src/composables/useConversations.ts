import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useWorkflow } from './useWorkflow.js';
import { useConsultationForm } from './useConsultationForm.js';
import { formErrorMessages } from './form-error-messages.js';
import {
  clarificationChoiceRequestSchema,
  clarificationChoiceResponseSchema,
  clarificationListResponseSchema,
  conversationDetailResponseSchema,
  conversationIdSchema,
  conversationListResponseSchema,
  createConversationResponseSchema,
  knowledgeUnavailableAnswer,
  messageListResponseSchema,
  sendMessageResponseSchema,
  visitorSessionResponseSchema,
  type Clarification,
  type ClarificationChoiceRequest,
  type Conversation,
  type ConversationMessage,
} from '@gard/contracts';

const conflictMessages = new Map([
  ['RUN_ACTIVE', '当前会话仍在处理上一条消息，请等待完成或取消后再发送。'],
  ['CHOICE_TARGET_REQUIRED', '请在对应问题下点击选项继续查询。预约草稿不会变更。'],
  ['FORM_INTERRUPT_CONFLICT', '预约状态已更新，请核对最新草稿后重试。'],
  ...formErrorMessages,
  ['FORM_RESUME_LIMIT', '草稿的续填次数已达上限，请取消后重新预约。'],
  ['CONVERSATION_FULL', '该会话已达到消息数量上限，请新建会话。'],
]);

class ChatRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(
      status === 401
        ? '会话凭证已失效，请重新开始咨询。'
        : status === 403 && code === 'ORIGIN_REJECTED'
          ? '当前访问地址未获客服服务授权，请从配置的客服入口打开页面。'
          : status === 429
            ? '请求过于频繁，请稍等片刻再试。'
            : status === 404
              ? '找不到此会话，或当前匿名身份无权访问。'
              : status === 409
                ? (conflictMessages.get(code ?? '') ??
                  '重试内容与已保存内容不一致，请刷新历史后再试。')
                : status === 422
                  ? (formErrorMessages.get(code ?? '') ??
                    '预约补充信息未通过校验，请核对最新草稿。')
                  : status === 503
                    ? '会话服务暂不可用，请稍后重试。'
                    : '请求未能完成，请稍后重试。',
    );
  }
}

type Job = {
  controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
  timedOut: boolean;
};
type Draft = { content: string; clientMessageId: string | null; submittedAt?: number };
type AnswerMetric = 'first_useful_answer' | 'response_wait_timeout' | 'no_evidence' | 'feedback';
type AnswerTiming = {
  started: number;
  runId?: string;
  sequence?: number;
  frame?: number;
  metric?: AnswerMetric;
};

export function useConversations() {
  const route = useRoute();
  const router = useRouter();
  const selectedId = computed(() => (typeof route.params.id === 'string' ? route.params.id : ''));
  const ready = ref(false);
  const identityRequired = ref(false);
  const identityLoading = ref(false);
  const identityError = ref('');
  const conversations = shallowRef<Conversation[]>([]);
  const total = ref(0);
  const page = ref(1);
  const pageSize = 20;
  const listLoading = ref(false);
  const listError = ref('');
  const creating = ref(false);
  const createError = ref('');
  const conversation = shallowRef<Conversation | null>(null);
  const messages = shallowRef<ConversationMessage[]>([]);
  const detailLoading = ref(false);
  const detailError = ref('');
  const olderLoading = ref(false);
  const olderError = ref('');
  const beforeSequence = ref<number | null>(null);
  const hasMore = ref(false);
  const draft = ref('');
  const sending = ref(false);
  const sendError = ref('');
  const savedNotice = ref('');
  const historyRefreshError = ref('');
  const clarifications = shallowRef<Clarification[]>([]);
  const choosing = shallowRef<ClarificationChoiceRequest | null>(null);
  const clarificationError = ref('');
  const choiceError = ref('');
  const answerTiming = shallowRef<AnswerTiming>();
  const drafts = new Map<string, Draft>();
  const jobs = new Map<string, Job>();
  let pendingConversationId: string | null = null;
  const workflow = useWorkflow({
    onUnauthorized: clearIdentity,
    onTerminal: refreshHistory,
    onWaitingPreview: loadClarifications,
    onRuns: (runs) => consultation.load(selectedId.value, runs),
  });
  const consultation = useConsultationForm({
    isBusy: () => workflow.busyForChanges.value || sending.value || !!choosing.value,
    onUnauthorized: clearIdentity,
    onAction: workflow.beginAction,
    onAccepted: async (id, run) => {
      workflow.trackAccepted(id, run.id, run.userMessageId, Date.now());
      await workflow.load(id, run.id);
    },
  });

  function clearAnswerTiming(metric?: AnswerMetric) {
    const timing = answerTiming.value;
    if (!timing) return;
    if (timing.frame !== undefined) cancelAnimationFrame(timing.frame);
    answerTiming.value = undefined;
    if (metric) performance.measure(`gard.chat.${metric}`, { start: timing.started });
  }

  watch(
    [
      answerTiming,
      messages,
      workflow.run,
      workflow.partialAnswer,
      workflow.answerKind,
      workflow.responseWaitExpired,
    ],
    ([timing, history, current, answer, kind, expired]) => {
      if (!timing?.runId || timing.runId !== current?.id) return;
      if (current.status === 'waiting_input') {
        clearAnswerTiming();
        return;
      }
      const stored = history.find(
        (message) =>
          message.role === 'assistant' &&
          message.runId === timing.runId &&
          message.sequence > (timing.sequence ?? Infinity) &&
          message.content.trim(),
      );
      const visible = answer.trim() || stored?.content.trim();
      if (visible) {
        if (!kind && !stored?.sources.length && visible !== knowledgeUnavailableAnswer) {
          clearAnswerTiming();
          return;
        }
        timing.metric =
          kind === 'feedback'
            ? 'feedback'
            : kind === 'no_evidence' || visible === knowledgeUnavailableAnswer
              ? 'no_evidence'
              : 'first_useful_answer';
        if (typeof requestAnimationFrame === 'undefined') clearAnswerTiming(timing.metric);
        else if (timing.frame === undefined)
          timing.frame = requestAnimationFrame(() => {
            delete timing.frame;
            if (answerTiming.value === timing) clearAnswerTiming(timing.metric);
          });
      } else if (expired || current.errorCode === 'RUN_TIMEOUT') {
        clearAnswerTiming('response_wait_timeout');
      } else if (current.status === 'failed' || current.status === 'cancelled') {
        clearAnswerTiming();
      } else if (timing.frame !== undefined) {
        cancelAnimationFrame(timing.frame);
        delete timing.frame;
      }
    },
    { flush: 'post' },
  );

  function cancel(key: string) {
    const job = jobs.get(key);
    if (!job) return;
    jobs.delete(key);
    clearTimeout(job.timer);
    job.controller.abort();
  }
  function start(key: string) {
    cancel(key);
    const job: Job = { controller: new AbortController(), timer: undefined, timedOut: false };
    job.timer = setTimeout(() => {
      job.timedOut = true;
      job.controller.abort();
    }, 15_000);
    jobs.set(key, job);
    return job;
  }
  function current(key: string, job: Job) {
    return jobs.get(key) === job;
  }
  function finish(key: string, job: Job) {
    if (current(key, job)) {
      clearTimeout(job.timer);
      jobs.delete(key);
    }
  }
  async function request<T>(
    path: string,
    schema: { parse(value: unknown): T },
    job: Job,
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(path, {
      credentials: 'same-origin',
      signal: job.controller.signal,
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new ChatRequestError(response.status, error?.error?.code);
    }
    return schema.parse(await response.json());
  }
  function resetDetail() {
    cancel('clarifications');
    cancel('choice');
    clarifications.value = [];
    choosing.value = null;
    clarificationError.value = '';
    choiceError.value = '';
    clearAnswerTiming();
    workflow.reset();
    consultation.reset();
    conversation.value = null;
    messages.value = [];
    beforeSequence.value = null;
    hasMore.value = false;
    detailLoading.value = false;
    olderLoading.value = false;
    sending.value = false;
    detailError.value = '';
    olderError.value = '';
    sendError.value = '';
    savedNotice.value = '';
    historyRefreshError.value = '';
  }
  function clearIdentity() {
    for (const key of jobs.keys()) cancel(key);
    ready.value = false;
    identityRequired.value = true;
    conversations.value = [];
    total.value = 0;
    listLoading.value = false;
    creating.value = false;
    identityLoading.value = false;
    listError.value = '';
    createError.value = '';
    pendingConversationId = null;
    drafts.clear();
    draft.value = '';
    resetDetail();
  }
  function errorMessage(cause: unknown, job: Job) {
    if (cause instanceof ChatRequestError && cause.status === 401) {
      clearIdentity();
      return '';
    }
    return job.timedOut
      ? '请求超时；写入结果可能已保存，请使用原内容重试。'
      : cause instanceof ChatRequestError
        ? cause.message
        : '连接失败或响应格式不正确，请稍后重试。';
  }

  async function loadList(targetPage = page.value) {
    if (identityRequired.value) return;
    const job = start('list');
    listLoading.value = true;
    listError.value = '';
    try {
      const result = await request(
        `/api/conversations?page=${targetPage}&pageSize=${pageSize}`,
        conversationListResponseSchema,
        job,
      );
      if (!current('list', job)) return;
      conversations.value = result.data;
      total.value = result.total;
      page.value = result.page;
      const wasReady = ready.value;
      ready.value = true;
      if (!wasReady) {
        const latest = result.data[0];
        if (latest && !selectedId.value) await router.replace(`/chat/${latest.id}`);
        else void loadDetail();
      }
    } catch (cause) {
      if (current('list', job)) listError.value = errorMessage(cause, job);
    } finally {
      if (current('list', job)) listLoading.value = false;
      finish('list', job);
    }
  }

  async function establishIdentity() {
    if (identityLoading.value || !identityRequired.value) return;
    identityError.value = '';
    const job = start('identity');
    identityLoading.value = true;
    try {
      await request('/api/visitor-session', visitorSessionResponseSchema, job, {});
      if (!current('identity', job)) return;
      identityRequired.value = false;
      await router.replace('/chat');
      await loadList(1);
      if (identityRequired.value) {
        identityError.value = '浏览器未能保留会话凭证。请允许此网站使用 Cookie，然后重新开始咨询。';
      } else if (current('identity', job) && ready.value && !conversations.value.length) {
        await createConversation();
      }
    } catch (cause) {
      if (current('identity', job)) identityError.value = errorMessage(cause, job);
    } finally {
      if (current('identity', job)) identityLoading.value = false;
      finish('identity', job);
    }
  }

  async function createConversation() {
    if (!ready.value || creating.value) return;
    pendingConversationId ??= crypto.randomUUID();
    const job = start('create');
    creating.value = true;
    createError.value = '';
    try {
      const result = await request('/api/conversations', createConversationResponseSchema, job, {
        clientConversationId: pendingConversationId,
        title: '新会话',
      });
      if (!current('create', job)) return;
      pendingConversationId = null;
      void loadList(1);
      await router.push(`/chat/${result.data.id}`);
    } catch (cause) {
      if (current('create', job)) createError.value = errorMessage(cause, job);
    } finally {
      if (current('create', job)) creating.value = false;
      finish('create', job);
    }
  }

  async function loadDetail() {
    if (!ready.value || !selectedId.value) return;
    cancel('older');
    olderLoading.value = false;
    if (!conversationIdSchema.safeParse(selectedId.value).success) {
      detailError.value = '会话地址无效，请从左侧列表选择会话。';
      return;
    }
    const job = start('detail');
    const id = selectedId.value;
    detailLoading.value = true;
    detailError.value = '';
    try {
      // Take the events watermark before loading history. Events committed in
      // between are either replayed by the stream or already present in history.
      await workflow.load(id);
      if (!current('detail', job)) return;
      const [detail, history] = await Promise.all([
        request(`/api/conversations/${id}`, conversationDetailResponseSchema, job),
        request(`/api/conversations/${id}/messages?limit=30`, messageListResponseSchema, job),
      ]);
      if (!current('detail', job)) return;
      conversation.value = detail.data;
      mergeMessages(history.data);
      beforeSequence.value = history.nextBeforeSequence;
      hasMore.value = history.hasMore;
      void loadClarifications();
    } catch (cause) {
      if (current('detail', job)) detailError.value = errorMessage(cause, job);
    } finally {
      if (current('detail', job)) detailLoading.value = false;
      finish('detail', job);
    }
  }

  function mergeMessages(incoming: ConversationMessage[]) {
    const byId = new Map(messages.value.map((message) => [message.id, message]));
    for (const message of incoming) byId.set(message.id, message);
    messages.value = [...byId.values()].sort((a, b) => a.sequence - b.sequence);
  }

  async function refreshHistory(runId?: string) {
    if (!ready.value || !selectedId.value) return false;
    const id = selectedId.value;
    const job = start('refresh');
    historyRefreshError.value = '';
    try {
      const [detail, history] = await Promise.all([
        request(`/api/conversations/${id}`, conversationDetailResponseSchema, job),
        request(`/api/conversations/${id}/messages?limit=30`, messageListResponseSchema, job),
      ]);
      if (!current('refresh', job)) return false;
      conversation.value = detail.data;
      mergeMessages(history.data);
      void loadClarifications();
      // A resumed answer is revised at its original sequence, which may be
      // outside the last 30 messages the visitor has scrolled past.
      const original = runId && messages.value.find((m) => m.runId === runId && m.isFinalAnswer);
      if (original && !history.data.some((m) => m.id === original.id)) {
        const page = await request(
          `/api/conversations/${id}/messages?limit=1&beforeSequence=${original.sequence + 1}`,
          messageListResponseSchema,
          job,
        );
        if (!current('refresh', job)) return false;
        mergeMessages(page.data.filter((m) => m.id === original.id));
      }
      // Keep the older-page cursor so a completed answer cannot discard loaded history.
      void loadList();
      return true;
    } catch (cause) {
      if (current('refresh', job)) historyRefreshError.value = errorMessage(cause, job);
      return false;
    } finally {
      finish('refresh', job);
    }
  }

  async function loadClarifications() {
    const id = conversation.value?.id;
    if (!id || id !== selectedId.value) return;
    const job = start('clarifications');
    try {
      const response = await request(
        `/api/conversations/${id}/clarifications`,
        clarificationListResponseSchema,
        job,
      );
      if (!current('clarifications', job)) return;
      clarifications.value = response.data;
      clarificationError.value = '';
    } catch (cause) {
      if (!current('clarifications', job)) return;
      if (cause instanceof ChatRequestError && cause.status === 401) clearIdentity();
      else clarificationError.value = '暂时无法读取可选项，请重新读取。';
    } finally {
      finish('clarifications', job);
    }
  }

  function discardChoice({ runId, taskId, version }: Clarification) {
    cancel('clarifications');
    clarifications.value = clarifications.value.filter(
      (c) => c.runId !== runId || c.taskId !== taskId || c.version !== version,
    );
  }

  async function choose(item: Clarification, choiceId: string) {
    const id = conversation.value?.id;
    if (
      !id ||
      id !== selectedId.value ||
      choosing.value ||
      clarificationError.value ||
      sending.value ||
      consultation.submitting.value ||
      workflow.busyForChanges.value ||
      workflow.cancelling.value ||
      !clarifications.value.includes(item) ||
      !item.choices.some((candidate) => candidate.id === choiceId)
    )
      return;
    if (Date.parse(item.expiresAt) <= Date.now()) {
      choiceError.value = '本次选择已过期，请重新提问。';
      discardChoice(item);
      void loadClarifications();
      return;
    }
    const { runId, taskId, version } = item;
    const body = clarificationChoiceRequestSchema.parse({ runId, taskId, version, choiceId });
    const submittedAt = Date.now();
    const job = start('choice');
    choosing.value = body;
    choiceError.value = '';
    workflow.beginAction();
    try {
      const result = await request(
        `/api/conversations/${id}/clarifications`,
        clarificationChoiceResponseSchema,
        job,
        body,
      );
      if (!current('choice', job)) return;
      if (result.runId !== runId) throw new Error('Unexpected clarification target');
      discardChoice(item);
      await workflow.followClarification(runId, submittedAt);
      if (current('choice', job) && !workflow.active.value) void refreshHistory(runId);
    } catch (cause) {
      if (!current('choice', job)) return;
      if (cause instanceof ChatRequestError && cause.status === 401) return clearIdentity();
      if (cause instanceof ChatRequestError && cause.code === 'RUN_ACTIVE') {
        choiceError.value = cause.message;
      } else {
        const stale = cause instanceof ChatRequestError && [404, 409, 410].includes(cause.status);
        if (stale) discardChoice(item);
        choiceError.value = stale
          ? '本次选择已更新或过期，请核对当前回答。'
          : '暂时无法确认选择结果，请核对当前回答后再试。';
        // A lost response or a second tab may already have consumed this version.
        void refreshHistory(runId);
      }
    } finally {
      if (current('choice', job)) choosing.value = null;
      finish('choice', job);
    }
  }

  async function loadOlder() {
    if (!ready.value || !conversation.value || olderLoading.value || !beforeSequence.value) return;
    const job = start('older');
    olderLoading.value = true;
    olderError.value = '';
    try {
      const history = await request(
        `/api/conversations/${selectedId.value}/messages?limit=30&beforeSequence=${beforeSequence.value}`,
        messageListResponseSchema,
        job,
      );
      if (!current('older', job)) return;
      mergeMessages(history.data);
      beforeSequence.value = history.nextBeforeSequence;
      hasMore.value = history.hasMore;
    } catch (cause) {
      if (current('older', job)) olderError.value = errorMessage(cause, job);
    } finally {
      if (current('older', job)) olderLoading.value = false;
      finish('older', job);
    }
  }

  function updateDraft(value: string) {
    if (sending.value || value === draft.value) return;
    const previous = drafts.get(selectedId.value);
    draft.value = value;
    drafts.set(
      selectedId.value,
      previous?.content.trim() === value.trim()
        ? { ...previous, content: value }
        : { content: value, clientMessageId: null },
    );
    sendError.value = '';
    savedNotice.value = '';
  }

  async function sendMessage() {
    if (
      !ready.value ||
      !conversation.value ||
      sending.value ||
      choosing.value ||
      consultation.submitting.value ||
      detailLoading.value ||
      workflow.busy.value
    )
      return;
    const content = draft.value.trim();
    if (!content || draft.value.length > 4000) return;
    const id = selectedId.value;
    const entry = drafts.get(id) ?? { content: draft.value, clientMessageId: null };
    const hasOpenForm = workflow.runs.value.some(
      (run) => run.status === 'waiting_input' && !!run.interruptId,
    );
    clearAnswerTiming();
    if (!entry.clientMessageId && !hasOpenForm) answerTiming.value = { started: performance.now() };
    entry.clientMessageId ??= crypto.randomUUID();
    drafts.set(id, entry);
    const submittedAt = (entry.submittedAt ??= Date.now());
    const job = start('send');
    sending.value = true;
    choiceError.value = '';
    workflow.beginAction();
    sendError.value = '';
    savedNotice.value = '';
    try {
      const result = await request(
        `/api/conversations/${id}/messages`,
        sendMessageResponseSchema,
        job,
        {
          clientMessageId: entry.clientMessageId,
          content,
        },
      );
      if (!current('send', job)) return;
      mergeMessages([result.data]);
      drafts.delete(id);
      draft.value = '';
      savedNotice.value =
        result.processing === 'queued'
          ? '消息已接收。'
          : result.processing === 'not_configured'
            ? '消息已保存，此消息未关联智能回复任务。'
            : '';
      if (result.runId) {
        if (!hasOpenForm) {
          if (result.duplicate) clearAnswerTiming();
          else if (answerTiming.value)
            answerTiming.value = {
              started: answerTiming.value.started,
              runId: result.runId,
              sequence: result.data.sequence,
            };
        } else {
          clearAnswerTiming();
        }
        workflow.trackAccepted(id, result.runId, result.data.id, submittedAt);
        if (result.duplicate) void workflow.load(id, result.runId);
        if (consultation.editable.value) void refreshHistory();
        else void loadList();
      } else {
        clearAnswerTiming();
        void refreshHistory();
      }
    } catch (cause) {
      if (current('send', job)) {
        clearAnswerTiming(job.timedOut ? 'response_wait_timeout' : undefined);
        if (cause instanceof ChatRequestError && cause.code === 'CHOICE_TARGET_REQUIRED') {
          choiceError.value = cause.message;
          void loadClarifications();
          return;
        }
        sendError.value = errorMessage(cause, job);
        if (
          cause instanceof ChatRequestError &&
          !(cause.code === 'RUN_ACTIVE' && workflow.busyForChanges.value) &&
          ['RUN_ACTIVE', 'FORM_VERSION_CONFLICT', 'FORM_INTERRUPT_CONFLICT'].includes(
            cause.code ?? '',
          )
        )
          void workflow.load(id);
      }
    } finally {
      if (current('send', job)) sending.value = false;
      finish('send', job);
    }
  }

  watch(selectedId, () => {
    for (const key of ['detail', 'older', 'send', 'create', 'refresh']) cancel(key);
    creating.value = false;
    createError.value = '';
    resetDetail();
    draft.value = drafts.get(selectedId.value)?.content ?? '';
    void loadDetail();
  });
  onBeforeUnmount(() => {
    clearAnswerTiming();
    for (const key of jobs.keys()) cancel(key);
    workflow.reset();
    consultation.reset();
    drafts.clear();
  });
  void loadList(1);

  return {
    selectedId,
    ready,
    identityRequired,
    identityLoading,
    identityError,
    conversations,
    total,
    page,
    pageSize,
    listLoading,
    listError,
    creating,
    createError,
    conversation,
    messages,
    detailLoading,
    detailError,
    olderLoading,
    olderError,
    hasMore,
    draft,
    sending,
    sendError,
    savedNotice,
    historyRefreshError,
    clarifications,
    choosing,
    clarificationError,
    choiceError,
    loadClarifications,
    choose,
    loadList,
    establishIdentity,
    createConversation,
    loadDetail,
    loadOlder,
    updateDraft,
    sendMessage,
    refreshHistory,
    workflow,
    consultation,
  };
}
