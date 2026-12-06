import { describe, expect, it, vi } from 'vitest';
import type { StructuredModel } from '../adapters/deepseek.js';
import { buildApp } from '../app.js';
import type {
  ChatDraftContext,
  ConversationRepository,
} from '../repositories/conversation-repository.js';
import { createChatMessageRouter } from './chat-message-router.js';
import { AgentError } from './errors.js';

const draft: ChatDraftContext = {
  runId: '7b30db8b-68c7-413b-b61e-e491abf7c408',
  interruptId: 'interrupt-1',
  expectedVersion: 2,
  missing: ['name', 'contact', 'consent'],
};
const emptyFields = { name: null, contact: null, auctionSessionId: null, question: null };
const question = '这周末有什么拍卖会？';
const signal = new AbortController().signal;

function setup(response: unknown) {
  const generate = vi.fn<StructuredModel['generate']>().mockResolvedValue(response);
  return { generate, route: createChatMessageRouter({ generate } as StructuredModel) };
}

describe('routing a chat message while a consultation is waiting', () => {
  it('ties an explicit update and a separate question to the observed interruption', async () => {
    const { route, generate } = setup({
      intent: 'mixed',
      fields: { ...emptyFields, name: '示例访客' },
      question,
    });
    const text = `我叫示例访客，${question}`;
    await expect(route(text, draft, signal)).resolves.toEqual({
      kind: 'resume',
      runId: draft.runId,
      interruptId: draft.interruptId,
      expectedVersion: draft.expectedVersion,
      fields: { name: '示例访客' },
      question,
    });
    expect(generate).toHaveBeenCalledWith(
      'consultation_message_route',
      expect.anything(),
      expect.any(String),
      { text, missing: draft.missing },
      expect.any(AbortSignal),
    );
  });

  it('routes an independent question without updating the waiting draft', async () => {
    const { route } = setup({ intent: 'ask', fields: emptyFields, question });
    await expect(route(question, draft, signal)).resolves.toEqual({ kind: 'ask', question });
  });

  it('routes a field-only reply without creating a follow-up question', async () => {
    const { route } = setup({
      intent: 'update',
      fields: { ...emptyFields, contact: 'visitor@example.test' },
      question: null,
    });
    await expect(route('我的联系方式是 visitor@example.test', draft, signal)).resolves.toEqual({
      kind: 'resume',
      runId: draft.runId,
      interruptId: draft.interruptId,
      expectedVersion: draft.expectedVersion,
      fields: { contact: 'visitor@example.test' },
    });
  });

  it('accepts one formatted phone and a question with equivalent trailing punctuation', async () => {
    const { route } = setup({
      intent: 'mixed',
      fields: { contact: '１３８００１３８０００' },
      question: '这周末有什么拍卖会?',
    });
    await expect(
      route('电话是 138 0013 8000， 这周末有什么拍卖会。', draft, signal),
    ).resolves.toMatchObject({
      kind: 'resume',
      fields: { contact: '13800138000' },
      question: '这周末有什么拍卖会?',
    });
  });

  it.each([
    ['电话是 138，其他数字是 0013 8000', '13800138000'],
    ['电话是138 0013 8000abc', '1380013'],
    ['我的邮箱是 oldalice@example.com', 'alice@example.com'],
  ])('rejects an incomplete or assembled contact %#', async (text, contact) => {
    const { route } = setup({ intent: 'update', fields: { contact }, question: null });
    await expect(route(text, draft, signal)).resolves.toMatchObject({ kind: 'clarify' });
  });

  it.each(['138 0013 8000 是登记电话吗？', '138 0013 8000-2号拍场什么时候开始？'])(
    'excludes a repeated contact from the follow-up question %#',
    async (privateQuestion) => {
      const { route } = setup({
        intent: 'mixed',
        fields: { contact: '13800138000' },
        question: privateQuestion,
      });
      await expect(
        route(`我的号码是 13800138000。${privateQuestion}`, draft, signal),
      ).resolves.toMatchObject({ kind: 'clarify' });
    },
  );

  it.each([
    { intent: 'mixed', fields: { ...emptyFields, name: '其他人' }, question },
    { intent: 'mixed', fields: { ...emptyFields, name: '示例访客' }, question: '有瓷器拍卖吗？' },
    {
      intent: 'mixed',
      fields: { ...emptyFields, name: '示例访客' },
      question: `示例访客，${question}`,
    },
    {
      intent: 'update',
      fields: { ...emptyFields, name: '示例访客', consent: true },
      question: null,
    },
    { intent: 'ask', fields: { ...emptyFields, name: '示例访客' }, question },
    { intent: 'unclear', fields: emptyFields, question: null },
  ])('clarifies an unsupported action %#', async (response) => {
    const { route } = setup(response);
    await expect(route(`我叫示例访客，${question}`, draft, signal)).resolves.toMatchObject({
      kind: 'clarify',
    });
  });

  it.each(['同意联系', '确认提交', '取消预约', '不约了'])(
    'leaves "%s" to the explicit appointment controls',
    async (text) => {
      const { route, generate } = setup(null);
      await expect(route(text, draft, signal)).resolves.toEqual({
        kind: 'clarify',
        reply: expect.stringContaining('使用聊天中的预约操作'),
      });
      expect(generate).not.toHaveBeenCalled();
    },
  );

  it('keeps unexpected routing errors visible', async () => {
    const { route, generate } = setup(null);
    generate.mockRejectedValueOnce(new Error('fixture provider failure'));
    await expect(route(question, draft, signal)).rejects.toMatchObject({
      code: 'CHAT_ROUTING_UNAVAILABLE',
      status: 503,
    });
  });

  it.each(['MODEL_UNAVAILABLE', 'MODEL_NOT_CONFIGURED'])(
    'degrades %s to a read-only question or clarification',
    async (code) => {
      const { route, generate } = setup(null);
      generate.mockRejectedValue(new AgentError(code, 'unavailable'));
      await expect(route(question, draft, signal)).resolves.toEqual({ kind: 'ask', question });
      await expect(route('张三', draft, signal)).resolves.toMatchObject({ kind: 'clarify' });
      await expect(route('张三。保证金什么时候退？', draft, signal)).resolves.toMatchObject({
        kind: 'clarify',
      });
      await expect(
        route(`电话是 138 0013 8000，${question}`, draft, signal),
      ).resolves.toMatchObject({ kind: 'clarify' });
    },
  );

  it('aborts a stalled classifier and degrades within the request deadline', async () => {
    vi.useFakeTimers();
    try {
      const { route, generate } = setup(null);
      generate.mockReturnValueOnce(new Promise(() => {}));
      const completed = expect(route(question, draft, signal)).resolves.toEqual({
        kind: 'ask',
        question,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await completed;
      expect(generate.mock.calls[0]?.[4].aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for clarification when the model adapter rejects malformed output', async () => {
    const { route, generate } = setup(null);
    generate.mockRejectedValueOnce(new AgentError('MODEL_OUTPUT', 'fixture malformed output'));
    await expect(route(question, draft, signal)).resolves.toMatchObject({ kind: 'clarify' });
  });
});

it('passes one routing decision through the message endpoint and reuses a prepared duplicate', async () => {
  const conversationId = 'd5c9e6bb-7c0e-4a69-9d8c-ec82f2994549';
  const input = {
    clientMessageId: 'c58bb944-b34c-4a1a-8f95-f16daefdd221',
    content: `我叫示例访客，${question}`,
  };
  const accepted = {
    data: {
      ...input,
      id: 'd31bfde4-147e-45e9-9875-78ef48b7b8d3',
      conversationId,
      role: 'user' as const,
      runId: draft.runId,
      sources: [],
      sequence: 1,
      createdAt: '2026-12-05T00:00:00Z',
    },
    duplicate: false as const,
    processing: 'queued' as const,
    runId: draft.runId,
  };
  const prepareChat = vi
    .fn<NonNullable<ConversationRepository['prepareChat']>>()
    .mockResolvedValueOnce({ duplicate: false, draft })
    .mockResolvedValueOnce({ duplicate: true, result: { ...accepted, duplicate: true } });
  const send = vi.fn<ConversationRepository['send']>().mockResolvedValue(accepted);
  const { route, generate } = setup({
    intent: 'mixed',
    fields: { ...emptyFields, name: '示例访客' },
    question,
  });
  const repository: ConversationRepository = {
    establishSession: vi.fn(),
    create: vi.fn(),
    list: vi.fn(),
    detail: vi.fn(),
    history: vi.fn(),
    close: vi.fn(),
    prepareChat,
    send,
  };
  const origin = 'http://127.0.0.1:5173';
  const app = buildApp('silent', {
    conversationRepository: repository,
    routeChatMessage: route,
    conversationConfig: () => ({ sessionSecret: 'x'.repeat(32), webOrigin: origin }),
  });
  try {
    for (const statusCode of [202, 200]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/messages`,
        payload: input,
        headers: { origin, cookie: `gard_visitor=${'y'.repeat(43)}` },
      });
      expect(response.statusCode).toBe(statusCode);
      expect(response.json()).toMatchObject({ runId: draft.runId, duplicate: statusCode === 200 });
    }
    expect(generate).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      conversationId,
      input,
      expect.any(Date),
      {
        kind: 'resume',
        runId: draft.runId,
        interruptId: draft.interruptId,
        expectedVersion: draft.expectedVersion,
        fields: { name: '示例访客' },
        question,
      },
    );
  } finally {
    await app.close();
  }
});
