import { Annotation, END, MemorySaver, START, StateGraph } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createCheckpointedEngine } from './engine.js';
import { orderedTasks, planTasks, type AgentTask } from './planner.js';
import { planFormTasks } from './form-planner.js';
import { redactContacts } from '../tools/contact-text.js';
import { AgentError, bounded } from './errors.js';
import type { StructuredModel } from '../adapters/deepseek.js';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import type { KnowledgeRetriever, KnowledgeChunk } from '../adapters/ragflow.js';
import type { KnowledgeReranker } from '../adapters/tei-reranker.js';
import type { AgentEvent, RunInput } from './ports.js';

const input: RunInput = {
  runId: 'test-run',
  conversationId: 'test-conversation',
  input: '须知和拍场',
  history: [],
};
const signal = () => new AbortController().signal;
const args = {
  q: null,
  city: null,
  category: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const task = (id: string, dependsOn: string[] = []): AgentTask => ({
  taskId: id,
  type: 'knowledge',
  question: id,
  dependsOn,
  arguments: args,
});
const chunk: KnowledgeChunk = {
  id: 'chunk',
  documentId: 'doc',
  title: '演示资料',
  url: null,
  version: '1',
  excerpt: '演示内容',
  text: '演示内容',
  score: 0.9,
};
function model(tasks: AgentTask[]): StructuredModel {
  return {
    async generate<T>(name: string, schema: z.ZodType<T>) {
      return schema.parse(
        name === 'customer_plan'
          ? { tasks }
          : name === 'knowledge_ranking'
            ? { ids: ['chunk'] }
            : { answer: '演示回答', citationIds: ['chunk'] },
      );
    },
  };
}
function fixture(
  tasks = [task('one')],
  retrieve: KnowledgeRetriever['retrieve'] = async () => [chunk],
  maxTools = 8,
) {
  const retriever = { retrieve: vi.fn(retrieve) };
  const engine = createCheckpointedEngine({
    model: model(tasks),
    retriever,
    auctions: {} as AuctionRepository,
    checkpointer: new MemorySaver(),
    maxTools,
  });
  return { engine, retriever };
}

describe('LangGraph plan and checkpointed execution (no services)', () => {
  it.each([
    ['请给abc@example.com发邮件并查第二场', '请给[联系方式]发邮件并查第二场'],
    ['联系138.0013.8000查拍场', '联系[联系方式]查拍场'],
    ['联系+86 138‑0013–8000查拍场', '联系[联系方式]查拍场'],
    ['138 0013 8000 2026-12-06 10:00 开拍', '[联系方式] 2026-12-06 10:00 开拍'],
    ['拍场demo-12345678电话１３８００１３８０００', '拍场demo-12345678电话[联系方式]'],
    ['/sessions/demo-12345678 2026-12-06 10:00', '/sessions/demo-12345678 2026-12-06 10:00'],
  ])('redacts only contacts and preserves the catalogue context in %s', (text, expected) => {
    expect(redactContacts(text)).toBe(expected);
  });
  it.each([false, true])(
    'sends contact-free history to the planner, including older snapshots (v2=%s)',
    async (v2) => {
      const request: RunInput = {
        ...input,
        input: '刚才第二场什么时候开始？',
        history: [
          {
            role: 'user',
            content: '我的邮箱是 visitor@example.test，电话是１３８ ００１３ ８０００',
          },
          { role: 'assistant', content: '/sessions/demo-a\n/sessions/demo-b' },
        ],
      };
      const structured = model([task('one')]);
      const generate = vi.spyOn(structured, 'generate');
      if (v2) await planFormTasks(structured, request, signal(), 5);
      else await planTasks(structured, request, signal(), 5, new Date());
      const payload = JSON.stringify(generate.mock.calls[0]?.[3]);
      expect(payload).toContain('/sessions/demo-b');
      expect(payload).toContain('[联系方式]');
      expect(payload).not.toMatch(/example|００１３|0013/u);
    },
  );

  it.each([undefined, 'retry-checkpoint'])(
    'serves a mixed-message FAQ directly, including a fresh retry %s',
    async (checkpointId) => {
      const generate = vi.fn(async () => {
        throw new Error('model is offline');
      });
      const engine = createCheckpointedEngine({
        model: { generate },
        retriever: { retrieve: vi.fn() },
        auctions: {} as AuctionRepository,
        checkpointer: new MemorySaver(),
        findReviewedFaq: async () => ({ answer: '审核答复', source: chunk }),
        validateModel: () => {
          throw new Error('credentials unavailable');
        },
      });
      await expect(
        engine.execute(
          {
            ...input,
            input: '哪里可以查看图录？',
            chatFollowUp: true,
            ...(checkpointId && { checkpointId }),
          },
          { signal: signal(), emit: async () => {} },
        ),
      ).resolves.toMatchObject({ answer: '审核答复' });
      expect(generate).not.toHaveBeenCalled();
    },
  );

  it('keeps failed mixed-message fast knowledge independently retryable', async () => {
    const { engine } = fixture([], async () => {
      throw new Error('offline');
    });
    await expect(
      engine.execute(
        { ...input, input: '什么是拍卖预展', chatFollowUp: true },
        { signal: signal(), emit: async () => {} },
      ),
    ).rejects.toMatchObject({ code: 'CHAT_QUESTION_FAILED' });
  });
  it('publishes only the reviewed direct FAQ answer before its reviewed details and citations', async () => {
    const { id, documentId, title, url, version, excerpt } = chunk;
    const source = { id, documentId, title, url, version, excerpt };
    const answer = '打开本地目录可浏览图录。';
    const details = '可以按类别筛选。';
    const generate = vi.fn(async () => {
      throw new Error('FAQ should bypass the model');
    });
    const retrieve = vi.fn(async () => {
      throw new Error('FAQ should bypass retrieval');
    });
    const engine = createCheckpointedEngine({
      model: { generate },
      retriever: { retrieve },
      auctions: {} as AuctionRepository,
      checkpointer: new MemorySaver(),
      findReviewedFaq: async () => ({ answer, details, source }),
    });
    const emit = vi.fn(async () => {});
    const result = await engine.execute(
      { ...input, graphVersion: 'agent-v2', input: '哪里可以查看图录？' },
      { signal: signal(), emit },
    );
    expect(emit.mock.calls).toEqual([
      [expect.objectContaining({ type: 'task.started', taskType: 'knowledge' })],
      [{ type: 'answer.preview', message: answer, taskId: null }],
      [expect.objectContaining({ type: 'task.completed' })],
    ]);
    expect(result).toEqual({ answer: `${answer}\n\n${details}`, sources: [source] });
    expect(generate).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('uses cross-encoder reranking but bypasses the planner and LLM rerank for a confident fast answer', async () => {
    const structured = model([]);
    const generate = vi.spyOn(structured, 'generate');
    const retrieve = vi.fn(async () => [chunk]);
    const rank = vi.fn<KnowledgeReranker['rank']>(async () => [{ index: 0, score: 0.95 }]);
    const emit = vi.fn(async () => {});
    const engine = createCheckpointedEngine({
      model: structured,
      retriever: { retrieve },
      auctions: {} as AuctionRepository,
      checkpointer: new MemorySaver(),
      reranker: { rank },
    });
    const result = await engine.execute(
      { ...input, graphVersion: 'agent-v2', input: '哪里可以查看图录？' },
      { signal: signal(), emit },
    );
    expect(result).toMatchObject({ answer: '演示回答', sources: [{ id: 'chunk' }] });
    expect(retrieve).toHaveBeenCalledOnce();
    expect(rank).toHaveBeenCalledOnce();
    expect(generate.mock.calls.map(([name]) => name)).toEqual(['grounded_answer_fast']);
    expect(emit.mock.calls).toEqual([
      [expect.objectContaining({ type: 'task.started', taskType: 'knowledge' })],
      [expect.objectContaining({ type: 'task.completed' })],
    ]);
  });

  it('does not publish uncited or raw retrieval text when the fast generator fails', async () => {
    const generate = vi.fn(async () => {
      throw new AgentError('MODEL_UNAVAILABLE', 'offline');
    });
    const emit = vi.fn<(event: AgentEvent) => Promise<void>>(async () => {});
    const engine = createCheckpointedEngine({
      model: { generate },
      retriever: { retrieve: async () => [chunk] },
      auctions: {} as AuctionRepository,
      checkpointer: new MemorySaver(),
    });
    const result = await engine.execute(
      { ...input, input: '什么是拍卖预展' },
      { signal: signal(), emit },
    );
    expect(result).toEqual({
      answer: '本次知识查询暂不可用，请稍后重试。',
      sources: [],
      feedback: 'feedback',
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(emit.mock.calls.map(([event]) => event)).not.toContainEqual(
      expect.objectContaining({ type: 'answer.preview' }),
    );
  });

  it('keeps a completed graph checkpoint when a question now has a reviewed answer', async () => {
    const emit = async () => {};
    const structured = model([task('one')]);
    const generate = vi.spyOn(structured, 'generate');
    const rank = vi.fn<KnowledgeReranker['rank']>(async () => [{ index: 0, score: 0.95 }]);
    const deps = {
      model: structured,
      retriever: { retrieve: async () => [chunk] },
      auctions: {} as AuctionRepository,
      checkpointer: new MemorySaver(),
      reranker: { rank },
    };
    const completed = await createCheckpointedEngine(deps).execute(input, {
      signal: signal(),
      emit,
    });
    const engine = createCheckpointedEngine({
      ...deps,
      findReviewedFaq: async () => ({ answer: 'new answer', source: chunk }),
    });
    await expect(engine.execute(input, { signal: signal(), emit })).resolves.toEqual(completed);
    expect(rank).toHaveBeenCalledOnce();
    expect(generate.mock.calls.map(([name]) => name)).toEqual(['customer_plan', 'grounded_answer']);
  });

  it('uses the planner even for previously hard-coded catalogue questions', async () => {
    const planned = [{}, { city: '北京', category: 'painting' }];
    const structured: StructuredModel = {
      async generate<T>(_name: string, schema: z.ZodType<T>) {
        return schema.parse({
          tasks: [
            {
              ...task('auction'),
              type: 'auction',
              arguments: {
                ...args,
                ...planned.shift(),
                recommend: true,
              },
            },
          ],
        });
      },
    };
    const generate = vi.spyOn(structured, 'generate');
    const retrieve = vi.fn(async () => []);
    const recommendations = vi.fn<AuctionRepository['recommendations']>(async () => ({
      data: [],
      isDemo: true,
    }));
    const emit = vi.fn(async () => {});
    const engine = createCheckpointedEngine({
      model: structured,
      retriever: { retrieve },
      auctions: {
        recommendations,
        listEvents: vi.fn(),
        eventDetail: vi.fn(),
        listSessions: vi.fn(),
        sessionDetail: vi.fn(),
        close: vi.fn(),
      },
      checkpointer: new MemorySaver(),
    });
    for (const question of ['最近有什么拍场？', '请推荐北京的书画拍场']) {
      await expect(
        engine.execute(
          { ...input, runId: question, graphVersion: 'agent-v2', input: question },
          { signal: signal(), emit },
        ),
      ).resolves.toMatchObject({
        answer: expect.stringContaining('没有符合条件的拍场'),
        sources: [],
      });
    }
    expect(recommendations.mock.calls.map(([query]) => query)).toEqual([
      { limit: 5 },
      { city: '北京', category: 'painting', limit: 5 },
    ]);
    expect(emit.mock.calls).toContainEqual([
      expect.objectContaining({ type: 'task.started', taskType: 'auction' }),
    ]);
    expect(generate.mock.calls.map(([name]) => name)).toEqual([
      'customer_plan_v2',
      'customer_plan_v2',
    ]);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('orders dependencies and rejects duplicate, missing, cyclic, oversize and invalid dates', () => {
    expect(
      orderedTasks({ tasks: [task('two', ['one']), task('one')] }).map((t) => t.taskId),
    ).toEqual(['one', 'two']);
    for (const tasks of [
      [task('one'), task('one')],
      [task('one', ['absent'])],
      [task('one', ['two']), task('two', ['one'])],
      Array.from({ length: 6 }, (_, i) => task(`a${i}`)),
      [{ ...task('one'), arguments: { ...args, dateFrom: '2027-01-02', dateTo: '2027-01-01' } }],
    ]) {
      expect(() => orderedTasks({ tasks })).toThrow();
    }
  });
  it('repairs an invalid plan once, then asks for clarification', async () => {
    const generate = vi.fn(async () => {
      throw new AgentError('MODEL_OUTPUT', 'invalid');
    });
    const result = await planTasks({ generate }, input, signal(), 5, new Date());
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result[0]?.type).toBe('clarify');
  });
  it('reuses a completed checkpoint without calling tools or emitting twice', async () => {
    const { engine, retriever } = fixture();
    const emit = vi.fn(async () => {});
    const first = await engine.execute(input, { signal: signal(), emit });
    if ('waiting' in first) throw new Error('read-only runs must not pause for forms');
    const count = emit.mock.calls.length;
    const second = await engine.execute(input, { signal: signal(), emit });
    expect(second).toEqual(first);
    expect(first.answer).toBe('演示回答');
    expect(first.sources[0]?.id).toBe('chunk');
    expect(retriever.retrieve).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(count);
  });
  it('resumes at a persisted task boundary after a failure without repeating completed retrieval', async () => {
    const { engine, retriever } = fixture([task('first'), task('second', ['first'])]);
    await expect(
      engine.execute(input, {
        signal: signal(),
        emit: async (event) => {
          if (event.type === 'task.started' && event.taskId === 'second')
            throw new Error('simulated process failure');
        },
      }),
    ).rejects.toThrow('simulated process failure');
    const answer = await engine.execute(input, { signal: signal(), emit: async () => {} });
    if ('waiting' in answer) throw new Error('read-only runs must not pause for forms');
    expect(answer.answer).toContain('second');
    expect(retriever.retrieve.mock.calls.map((call) => call[0])).toEqual(['first', 'second']);
  });
  it('starts a retried chat question at a fresh checkpoint under the same public run', async () => {
    let available = false;
    const { engine, retriever } = fixture([task('one'), task('two', ['one'])], async (question) => {
      if (question === 'two' && !available)
        throw new AgentError('RETRIEVAL_UNAVAILABLE', 'offline');
      return [chunk];
    });
    const followUp: RunInput = {
      ...input,
      graphVersion: 'agent-v2',
      executionMode: 'read_only',
      chatFollowUp: true,
    };
    const emit = vi.fn(async () => {});
    await expect(engine.execute(followUp, { signal: signal(), emit })).rejects.toMatchObject({
      code: 'CHAT_QUESTION_FAILED',
    });
    available = true;
    await expect(
      engine.execute({ ...followUp, checkpointId: 'retry-thread' }, { signal: signal(), emit }),
    ).resolves.toMatchObject({ answer: expect.stringContaining('演示回答') });
    expect(retriever.retrieve.mock.calls.map(([question]) => question)).toEqual([
      'one',
      'two',
      'one',
      'two',
    ]);
  });
  it('reserves each retry against the durable tool budget', async () => {
    const { engine, retriever } = fixture(
      [task('one'), task('two')],
      async () => {
        throw new AgentError('RETRIEVAL_UNAVAILABLE', 'offline', true);
      },
      2,
    );
    await expect(
      engine.execute(input, { signal: signal(), emit: async () => {} }),
    ).rejects.toMatchObject({ code: 'TOOL_BUDGET' });
    expect(retriever.retrieve).toHaveBeenCalledTimes(2);
  });
  it('does not call tools after cancellation and aborts a stuck operation', async () => {
    const { engine, retriever } = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(
      engine.execute(input, { signal: controller.signal, emit: async () => {} }),
    ).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
    expect(retriever.retrieve).not.toHaveBeenCalled();
    await expect(bounded(signal(), 5, async () => new Promise(() => {}))).rejects.toMatchObject({
      code: 'TOOL_TIMEOUT',
    });
  });
  it('does not fabricate answers when retrieval is empty and emits only application events', async () => {
    const { engine } = fixture([task('one')], async () => []);
    const events: AgentEvent[] = [];
    const result = await engine.execute(input, {
      signal: signal(),
      emit: async (event) => {
        events.push(event);
      },
    });
    if ('waiting' in result) throw new Error('read-only runs must not pause for forms');
    expect(result.sources).toEqual([]);
    expect(result.answer).toContain('无法确认');
    expect(events.map((event) => event.type)).toEqual([
      'plan.ready',
      'task.started',
      'task.completed',
    ]);
  });
  it('finishes an in-flight legacy read-only checkpoint after migration without replanning', async () => {
    const checkpointer = new MemorySaver();
    const legacyState = Annotation.Root({
      input: Annotation<RunInput>(),
      tasks: Annotation<AgentTask[]>(),
      index: Annotation<number>(),
      attempts: Annotation<number>(),
      retries: Annotation<number>(),
      results: Annotation<never[]>(),
    });
    // Seed the old graph's channel layout without any executionMode or form state.
    const legacy = new StateGraph(legacyState)
      .addNode('plan', () => ({
        tasks: [task('one')],
        index: 0,
        attempts: 0,
        retries: 0,
        results: [],
      }))
      .addNode('reserve', () => ({ attempts: 1 }))
      .addNode('execute', () => {
        throw new Error('old worker stopped');
      })
      .addEdge(START, 'plan')
      .addEdge('plan', 'reserve')
      .addEdge('reserve', 'execute')
      .addEdge('execute', END)
      .compile({ checkpointer });
    await expect(
      legacy.invoke(
        { input: { ...input, graphVersion: 'qa-v1' } },
        {
          configurable: { thread_id: input.runId },
        },
      ),
    ).rejects.toThrow('old worker stopped');
    const structured = model([]);
    const generate = vi.spyOn(structured, 'generate');
    const engine = createCheckpointedEngine({
      checkpointer,
      model: structured,
      retriever: { retrieve: async () => [chunk] },
      auctions: {} as AuctionRepository,
    });
    const migrated: RunInput = { ...input, graphVersion: 'agent-v2', executionMode: 'read_only' };
    const reserve = vi.fn<(kind: 'model' | 'tool') => Promise<boolean>>(async () => true);
    const options = {
      signal: signal(),
      emit: async () => {},
      runtime: { owner: { kind: 'planning' as const, runId: input.runId }, reserve },
    };
    await expect(
      engine.execute({ ...migrated, executionMode: 'standard' }, options),
    ).rejects.toMatchObject({ code: 'CHECKPOINT_INVALID' });
    await expect(engine.execute(migrated, options)).resolves.toMatchObject({ answer: '演示回答' });
    expect(reserve.mock.calls.map(([kind]) => kind)).toEqual(['tool', 'model']);
    expect(generate.mock.calls.map(([name]) => name)).toEqual(['grounded_answer']);
  });

  it('charges a replayed execute node after checkpoint recovery against the same budget', async () => {
    const { engine, retriever } = fixture([task('one')], async () => [chunk], 1);
    await expect(
      engine.execute(input, {
        signal: signal(),
        emit: async (event) => {
          if (event.type === 'task.completed') throw new Error('crash before task checkpoint');
        },
      }),
    ).rejects.toThrow();
    expect(retriever.retrieve).toHaveBeenCalledTimes(1);
    await expect(
      engine.execute(input, { signal: signal(), emit: async () => {} }),
    ).rejects.toMatchObject({ code: 'TOOL_BUDGET' });
    expect(retriever.retrieve).toHaveBeenCalledTimes(1);
  });
});
