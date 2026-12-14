import { effectScope } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  knowledgeUnavailableAnswer,
  type Clarification,
  type ClarificationChoiceRequest,
  type ConversationMessage,
  type SendMessageInput,
} from '@gard/contracts';
import { useConversations } from './useConversations.js';

const conversationId = '857a9b9c-849c-48dc-af02-e1094ba56bf2';
const messageId = 'a93dcf07-466c-408e-8e23-684f57d516ad';
const timestamp = '2026-11-27T00:00:00Z';
const conversation = {
  id: conversationId,
  title: '演示咨询',
  createdAt: timestamp,
  updatedAt: timestamp,
  messageCount: 0,
};
const guidance: ConversationMessage = {
  id: 'c80de3f1-57be-400b-bbda-69369a5769b3',
  conversationId,
  clientMessageId: null,
  role: 'assistant',
  content: '请明确要修改的预约字段。',
  createdAt: timestamp,
  sequence: 2,
  runId: null,
  sources: [],
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });

vi.mock('vue', async (importOriginal) => {
  const vue = await importOriginal<typeof import('vue')>();
  return { ...vue, onBeforeUnmount: vue.onScopeDispose };
});
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: conversationId } }),
  useRouter: () => ({}),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('chat message acknowledgement and retry', () => {
  it('uses the same sender ID after a lost acknowledgement and refreshes clarification history', async () => {
    const sent: SendMessageInput[] = [];
    let accepted: ConversationMessage | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const payload = JSON.parse(String(init.body)) as SendMessageInput;
          sent.push(payload);
          accepted ??= {
            id: messageId,
            conversationId,
            clientMessageId: payload.clientMessageId,
            role: 'user',
            content: payload.content,
            createdAt: timestamp,
            sequence: 1,
            runId: null,
            sources: [],
          };
          if (sent.length === 1) throw new TypeError('Connection lost');
          return json({ data: accepted, duplicate: true, processing: 'clarified', runId: null });
        }
        if (url.endsWith('/clarifications')) return json({ data: [] });
        if (url.includes('/runs')) return json({ data: [], eventCursor: 0, previews: [] });
        if (url.includes('/messages'))
          return json({
            data: accepted ? [accepted, guidance] : [],
            hasMore: false,
            nextBeforeSequence: null,
          });
        if (url.includes('?page='))
          return json({ data: [conversation], total: 1, page: 1, pageSize: 20 });
        return json({ data: conversation });
      }),
    );
    const scope = effectScope();
    try {
      const state = scope.run(useConversations)!;
      await vi.waitFor(() => expect(state.conversation.value?.id).toBe(conversationId));
      state.updateDraft('这个也改一下');
      await state.sendMessage();
      expect(state.sendError.value).toContain('连接失败');

      state.updateDraft('这个也改一下 ');
      await state.sendMessage();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toEqual(sent[0]);
      await vi.waitFor(() =>
        expect(state.messages.value.map((message) => message.content)).toEqual([
          '这个也改一下',
          guidance.content,
        ]),
      );
    } finally {
      scope.stop();
    }
  });
  it.each([
    ['answer.preview', '保证金通常原路退回', 'first_useful_answer'],
    ['answer.preview.feedback', '暂时无法回答第一项', 'feedback'],
    ['answer.preview.no_evidence', '本项缺少依据', 'no_evidence'],
    ['answer.delta', knowledgeUnavailableAnswer, 'no_evidence'],
    ['answer.no_evidence', '未找到与本次问题相关的现行规则', 'no_evidence'],
    ['answer.feedback', '请补充拍卖会名称', 'feedback'],
  ])('measures %s once after the live response becomes visible', async (type, content, metric) => {
    const run = {
      id: 'c80de3f1-57be-400b-bbda-69369a5769b3',
      conversationId,
      userMessageId: messageId,
      status: 'running',
      createdAt: timestamp,
      updatedAt: timestamp,
      lastEventSequence: 0,
      errorCode: null,
      errorMessage: null,
    };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let nextFrame!: FrameRequestCallback;
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      nextFrame = callback;
      return 1;
    });
    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const measure = vi.spyOn(performance, 'measure');
    const stream = new ReadableStream<Uint8Array>({ start: (value) => (controller = value) });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body)) as SendMessageInput;
        return json({
          data: {
            id: messageId,
            conversationId,
            clientMessageId: payload.clientMessageId,
            role: 'user',
            content: payload.content,
            createdAt: timestamp,
            sequence: 1,
            runId: run.id,
          },
          duplicate: false,
          processing: 'queued',
          runId: run.id,
        });
      }
      if (url.includes('/events'))
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      if (url === `/api/runs/${run.id}`) return json({ data: run });
      if (url.endsWith('/clarifications')) return json({ data: [] });
      if (url.endsWith('/runs')) return json({ data: [], eventCursor: 0, previews: [] });
      if (url.includes('/messages'))
        return json({ data: [], hasMore: false, nextBeforeSequence: null });
      if (url.includes('?page='))
        return json({ data: [conversation], total: 1, page: 1, pageSize: 20 });
      return json({ data: conversation });
    });
    vi.stubGlobal('fetch', fetch);
    const send = (seq: number, message: string) => {
      const event = {
        id: 'a62c81ad-09fb-4df3-aae1-87bbfa399068',
        runId: run.id,
        conversationSeq: seq,
        userMessageId: messageId,
        seq,
        type,
        message,
        taskId: null,
        createdAt: timestamp,
      };
      controller.enqueue(
        new TextEncoder().encode(
          `id: ${seq}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`,
        ),
      );
    };
    const scope = effectScope();
    try {
      const state = scope.run(useConversations)!;
      await vi.waitFor(() => expect(state.conversation.value?.id).toBe(conversationId));
      await vi.waitFor(() => expect(state.workflow.busy.value).toBe(false));
      state.updateDraft('保证金多久到账？');
      await state.sendMessage();
      send(1, content);
      await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledOnce());
      expect(measure).not.toHaveBeenCalled();
      expect(fetch.mock.calls.filter(([url]) => url.endsWith('/runs'))).toHaveLength(1);
      nextFrame(performance.now());
      expect(measure).toHaveBeenCalledOnce();
      expect(measure).toHaveBeenCalledWith(`gard.chat.${metric}`, { start: expect.any(Number) });
      send(2, '后续内容');
      await vi.waitFor(() => expect(state.workflow.events.value.at(-1)?.seq).toBe(2));
      expect(requestFrame).toHaveBeenCalledOnce();
      expect(measure).toHaveBeenCalledOnce();
    } finally {
      scope.stop();
      controller.close();
    }
  });
});

describe('query clarification actions', () => {
  const item: Clarification = {
    runId: 'f1a19c66-a8bf-40c5-97f7-0842072acb75',
    taskId: 'lookup',
    version: 2,
    expiresAt: '2099-01-01T00:00:00Z',
    question: '请选择拍场',
    choices: [
      { id: 'db4e7c6c-ac40-4b13-bcf8-430c8634e071', label: '墨韵清赏' },
      { id: 'e524a102-6134-42c5-acf1-206891a9b858', label: '玉色流光' },
    ],
  };
  const choiceId = item.choices[1]!.id;
  const target = `/api/conversations/${conversationId}/clarifications`;
  const scope = () => {
    const hooks = effectScope();
    const chosen = vi.fn(async (): Promise<Response> => json({ runId: item.runId }));
    const server = { data: [item], old: false };
    const posts: { url: string; payload: ClarificationChoiceRequest }[] = [];
    const stream = new ReadableStream<Uint8Array>();
    const previous = { ...guidance, isFinalAnswer: true, runId: item.runId };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posts.push({ url, payload: JSON.parse(String(init.body)) });
          return chosen();
        }
        if (url === target) return json({ data: server.data });
        if (url.includes('/events'))
          return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
        if (url.includes('?page='))
          return json({ data: [conversation], total: 1, page: 1, pageSize: 20 });
        if (url.endsWith('/runs')) return json({ data: [], eventCursor: 0, previews: [] });
        if (url.endsWith('limit=1&beforeSequence=3'))
          return json({
            data: [{ ...previous, content: '已选玉色流光' }],
            hasMore: false,
            nextBeforeSequence: null,
          });
        if (url.includes('/messages'))
          return json({
            data: server.old ? [] : [previous],
            hasMore: false,
            nextBeforeSequence: null,
          });
        return json({ data: conversation });
      }),
    );
    const state = hooks.run(useConversations)!;
    return { state, hooks, posts, server, chosen };
  };

  it('binds a choice to one task, blocks a second submission, and revises an older answer without sending the draft', async () => {
    const { state, hooks, posts, server } = scope();
    try {
      await vi.waitFor(() => expect(state.clarifications.value).toHaveLength(1));
      state.updateDraft('保留尚未发送的预约称呼');
      server.data = [{ ...item, taskId: 'sibling' }];
      server.old = true;
      const question = state.clarifications.value[0]!;
      await state.choose(question, crypto.randomUUID());
      await state.choose({ ...question, version: 1 }, choiceId);
      expect(posts).toHaveLength(0);
      const accepted = state.choose(question, choiceId);
      await state.choose(question, item.choices[0]!.id);
      await accepted;
      expect(posts).toEqual([
        {
          url: target,
          payload: { runId: item.runId, taskId: 'lookup', version: 2, choiceId },
        },
      ]);
      expect(state.draft.value).toBe('保留尚未发送的预约称呼');
      await vi.waitFor(() => expect(state.clarifications.value).toEqual(server.data));
      expect(state.messages.value[0]?.content).toBe('已选玉色流光');
      expect(state.choosing.value).toBeNull();
    } finally {
      hooks.stop();
    }
  });

  it('refreshes a superseded version without retrying automatically or rewriting form data', async () => {
    const { state, hooks, posts, server, chosen } = scope();
    try {
      await vi.waitFor(() => expect(state.clarifications.value).toHaveLength(1));
      const stale = state.clarifications.value[0]!;
      server.data = [{ ...item, version: 3 }];
      chosen.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await state.choose(stale, choiceId);
      await vi.waitFor(() => expect(state.clarifications.value).toEqual(server.data));
      expect(state.choiceError.value).toContain('已更新或过期');
      await state.choose(stale, choiceId);
      expect(posts).toHaveLength(1);
    } finally {
      hooks.stop();
    }
  });

  it('does not send an expired selection', async () => {
    const { state, hooks, posts, server } = scope();
    try {
      server.data = [{ ...item, expiresAt: '2000-01-01T00:00:00Z' }];
      await vi.waitFor(() => expect(state.clarifications.value).toHaveLength(1));
      await state.choose(state.clarifications.value[0]!, choiceId);
      expect(state.choiceError.value).toContain('过期');
      expect(posts).toHaveLength(0);
    } finally {
      hooks.stop();
    }
  });
});
