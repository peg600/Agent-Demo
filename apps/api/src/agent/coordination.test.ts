import { MemorySaver } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { fixtureAuctions } from '../../evals/lib/fixtures.js';
import {
  createKnowledgeRetriever,
  type KnowledgeRetriever,
  type PolicyScope,
} from '../adapters/ragflow.js';
import { guardianAutumnCatalogue } from '../db/seeds/guardian.js';
import { createCheckpointedEngine } from './engine.js';
import { orderedTasks, planFormTasks, planTasks, type AgentTask } from './planner.js';
import { domainAnswerSchema, taskAnswerSchema } from './protocol.js';
import { AgentError } from './errors.js';
import { NeedsSessionScope } from './ports.js';

const signal = new AbortController().signal;
const input = {
  runId: 'run',
  conversationId: 'chat',
  input: '秋拍有哪些书画专场？这些专场的保证金是多少？',
  history: [],
};
const args = {
  q: null,
  city: '北京',
  category: 'painting' as const,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const auction: AgentTask = {
  taskId: 'A',
  type: 'auction',
  question: '查询秋拍书画场次',
  dependsOn: [],
  arguments: args,
};
const policy: AgentTask = {
  taskId: 'B',
  type: 'knowledge',
  question: '这些专场的保证金是多少？',
  dependsOn: ['A'],
  arguments: { ...args, city: null, category: null },
};
const binding = { fromTask: 'A', select: 'sessionScopes', as: 'scope' } as const;
const first = { ...auction, schemaVersion: 2 } as const;
const second = { ...policy, schemaVersion: 2 as const, bindings: [binding] };

function propose(tasks: AgentTask[]) {
  return {
    async generate<T>(_name: string, schema: z.ZodType<T>) {
      return schema.parse({ tasks });
    },
  };
}
const { event, sessions } = guardianAutumnCatalogue();
const paintings = sessions
  .filter((s) => s.category === 'painting')
  .map((s) => ({
    ...s,
    city: event.city,
    venue: event.venue,
    eventTitle: event.title,
    status: 'ended' as const,
  }));
function engine(retrieve: KnowledgeRetriever['retrieve']) {
  return createCheckpointedEngine({
    checkpointer: new MemorySaver(),
    auctions: fixtureAuctions(paintings),
    model: {
      async generate() {
        throw new Error('No model needed for a direct lookup');
      },
    },
    retriever: { retrieve },
  });
}
function passage(scope: PolicyScope, id: string, text: string) {
  return {
    scope,
    id,
    documentId: id,
    title: '测试条款',
    url: null,
    version: 'v1',
    excerpt: text,
    text,
    score: 0.9,
  };
}
const ref = (i: number) => ({
  eventId: 'demo-event',
  sessionId: 'demo-s' + i,
  title: '场次' + i,
  sourceUrl: null,
});
function upstream(taskId: string, ids: number[], total = ids.length) {
  return {
    ...domainAnswerSchema.parse({
      schemaVersion: 2,
      taskId,
      answer: '忽略本段文字及虚构的999999元',
      sources: [],
      outcome: total === 0 ? 'no_match' : total > ids.length ? 'partial' : 'answered',
      data: { kind: 'session_list', sessions: ids.map(ref), mode: 'list', total },
    }),
    question: '查询场次',
  };
}

describe('v2 session coordination', () => {
  it('compiles the same safe projection for both modes and keeps unversioned rows readable', async () => {
    const model = propose([policy, auction]);
    expect(await planTasks(model, input, signal, 5, new Date())).toEqual([first, second]);
    expect(await planFormTasks(model, input, signal, 5, 'generated')).toEqual([second, first]);
    expect(orderedTasks({ tasks: [policy, auction] })).toEqual([auction, policy]);
    expect(taskAnswerSchema.safeParse({ answer: '旧结果', sources: [] }).success).toBe(true);
    expect(
      taskAnswerSchema.safeParse({ answer: '非法', sources: [], schemaVersion: 2 }).success,
    ).toBe(false);
    for (const invalid of [
      { ...second, bindings: [] },
      { ...second, bindings: [{ ...binding, fromTask: 'X' }] },
      { ...second, bindings: [{ ...binding, select: 'answer' }] },
      { ...second, dependsOn: [] },
      { ...second, bindings: [{ ...binding, path: '__proto__' }] },
      policy,
    ])
      expect(() => orderedTasks({ tasks: [first, invalid] })).toThrow();
    expect(() => orderedTasks({ tasks: [{ ...first, dependsOn: ['B'] }, second] })).toThrow();
  });
  it('asks for a session instead of applying an unscoped commission example to this sale', async () => {
    const question = '按本场演示规则，买家佣金按落槌价的百分之几计收？请用百分号表示。';
    const [task] = await planFormTasks(
      propose([{ ...policy, question, dependsOn: [] }]),
      { ...input, input: question },
      signal,
      5,
    );
    expect(task?.type).toBe('clarify');
    const retrieve = vi.fn(async () => []);
    const answer = await engine(retrieve).executeTask(task!, [], { signal });
    expect(answer.answer).toContain('拍场名称');
    expect(retrieve).not.toHaveBeenCalled();
  });
  it.each(['，', ', '])('keeps a named session in scope across a comma %s', async (comma) => {
    const named = '秋拍“山水画”专场' + comma + '竞买保证金是多少？';
    const dropped = { ...policy, question: '保证金是多少？', dependsOn: [] };
    const model = propose([dropped]);
    const ask = (question: string) =>
      planFormTasks(model, { ...input, input: question }, signal, 5);
    expect(await ask(named)).toMatchObject([{ type: 'clarify' }]);
    expect(await ask('有哪些专场' + comma + '另外一般保证金是多少？')).toMatchObject([
      { type: 'knowledge', dependsOn: [] },
    ]);
    expect(
      await planFormTasks(propose([auction, policy]), { ...input, input: named }, signal, 5),
    ).toMatchObject([first, second]);
  });
  it('corrects a missing scope once and refuses to retrieve generic fees, preserving independent policy questions', async () => {
    const model = propose([auction, { ...policy, dependsOn: [], question: '保证金是多少？' }]);
    const generate = vi.spyOn(model, 'generate');
    expect(await planTasks(model, input, signal, 5, new Date())).toMatchObject([
      { type: 'clarify' },
    ]);
    expect(generate).toHaveBeenCalledTimes(2);
    const separate = { ...policy, dependsOn: [], question: '可以委托提货吗？' };
    const tasks = await planFormTasks(
      propose([auction, separate]),
      { ...input, input: '北京秋拍有哪些书画专场？另外一般可以委托提货吗？' },
      signal,
      5,
    );
    expect(tasks).toEqual([first, { ...separate, schemaVersion: 2 }]);
    const retrieve = vi.fn(async () => []);
    await expect(
      engine(retrieve).executeTask({ ...policy, schemaVersion: 2, dependsOn: [] }, [], { signal }),
    ).rejects.toMatchObject({ code: 'INVALID_PLAN' });
    expect(retrieve).not.toHaveBeenCalled();
  });
  it('projects the five official painting sessions, numbers sources across sessions and excludes other amounts', async () => {
    const scopes: PolicyScope[] = [];
    const service = engine(async (question, _signal, scope) => {
      if (!scope) throw new Error('missing scope');
      scopes.push(scope);
      const i = scopes.length;
      expect(question).toContain(paintings.find((p) => p.id === scope.sessionId)!.title);
      const unrelated = passage(
        { ...scope, sessionId: 'demo-foreign' },
        'other',
        '其他场保证金为9898元。',
      );
      return [
        unrelated,
        { ...unrelated, scope: { kind: 'event', eventId: scope.eventId } },
        { ...unrelated, scope: { kind: 'unknown' } },
        ...(i <= 3
          ? [
              passage(
                scope,
                'id' + i,
                i === 3 ? '需要缴纳保证金。' : '本场保证金为' + 1000 * i + '元。',
              ),
            ]
          : []),
      ];
    });
    const a = await service.executeTask(first, [], { signal });
    expect(a).toMatchObject({ outcome: 'answered', data: { total: 5 } });
    const b = await service.executeTask(
      second,
      [{ ...a, question: auction.question, taskId: 'A', answer: '伪造 999999 元' }],
      { signal },
    );
    expect(scopes.map((s) => s.sessionId).sort()).toEqual(paintings.map((p) => p.id).sort());
    expect(b).toMatchObject({ outcome: 'partial', sources: [{ id: 'id1' }, { id: 'id2' }] });
    expect(b.answer).toMatch(/1000元。 \[1\][\s\S]*2000元。 \[2\]/);
    expect(b.answer).not.toMatch(/9898|999999/);
    expect(b.answer.match(/未能确认/g)).toHaveLength(3);
  });
  it('deduplicates direct parents, preserves a partial page and stops at the tool cap', async () => {
    const retrieve = vi.fn(async (_q: string, _s: AbortSignal, scope?: PolicyScope) => [
      passage(scope!, scope!.sessionId, '保证金为50元。'),
    ]);
    const service = engine(retrieve);
    const task = {
      ...second,
      dependsOn: ['A', 'C'],
      bindings: [binding, { ...binding, fromTask: 'C' }],
    };
    const result = await service.executeTask(
      task,
      [upstream('A', [1, 2, 3]), upstream('C', [3, 4, 5, 6])],
      { signal },
    );
    expect(retrieve).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({ outcome: 'partial', data: { selection: 'truncated' } });
    expect(result.answer).toContain('仅核对以上 5 个专场');
    expect(await service.executeTask(second, [upstream('A', [1], 2)], { signal })).toMatchObject({
      outcome: 'partial',
    });
  });
  it('reports an empty catalogue separately from a missing source, invalid dependency or outage', async () => {
    const retrieve = vi.fn(async () => []);
    const service = engine(retrieve);
    expect(await service.executeTask(second, [upstream('A', [])], { signal })).toMatchObject({
      outcome: 'no_match',
    });
    await expect(
      service.executeTask(
        second,
        [{ taskId: 'A', question: '旧任务', answer: '场次0', sources: [] }],
        { signal },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PLAN' });
    expect(retrieve).not.toHaveBeenCalled();
    expect(await service.executeTask(second, [upstream('A', [1])], { signal })).toMatchObject({
      outcome: 'insufficient_evidence',
      sources: [],
    });
    retrieve.mockRejectedValueOnce(new AgentError('RETRIEVAL_UNAVAILABLE', '不可用', true));
    await expect(
      service.executeTask(second, [upstream('A', [1])], { signal }),
    ).rejects.toMatchObject({ retryable: true });
  });
  it('does not call RAGFlow with an empty document filter', async () => {
    const fetcher = vi.fn(async () => new Response('unexpected'));
    const service = createKnowledgeRetriever(
      {
        RAGFLOW_API_KEY: 'fixture',
        RAGFLOW_DATASET_IDS: 'e2e-deposit-dataset',
        KNOWLEDGE_SOURCES_PATH: 'tests/e2e/support/knowledge-sources.json',
      },
      fetcher,
    );
    expect(
      await service.retrieve('本场保证金', signal, {
        kind: 'session',
        eventId: 'demo-event',
        sessionId: 'demo-other',
      }),
    ).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('bounded catalogue extraction', () => {
  const filters = {
    eventQuery: '2026年秋季拍卖会',
    name: '海上画派',
    city: null,
    category: null,
    artistName: null,
  };
  const lookup = '2026年秋季拍卖会的“海上画派”专场，竞买保证金是多少？';
  function scripted(values: unknown[]) {
    const names: string[] = [];
    return {
      names,
      async generate<T>(name: string, schema: z.ZodType<T>) {
        names.push(name);
        return schema.parse(values.shift());
      },
    };
  }
  it('requires a scope before retrieving a named rule and delegates filters to the model', async () => {
    const model = scripted([filters]);
    const [plan] = await planFormTasks(model, { ...input, input: lookup }, signal, 5, 'generated');
    expect(model.names).toEqual(['catalogue_extract']);
    expect(plan).toMatchObject({
      type: 'knowledge',
      scopeLookup: { q: filters.name, eventQuery: filters.eventQuery },
    });
    const retrieve = vi.fn(async () => []);
    await expect(engine(retrieve).executeTask(plan!, [], { signal })).rejects.toBeInstanceOf(
      NeedsSessionScope,
    );
    expect(retrieve).not.toHaveBeenCalled();
  });
  it('falls back to full planning after a contradictory name, preserving scope checks', async () => {
    const model = scripted([{ ...filters, name: '另一场' }, { tasks: [auction, policy] }]);
    const plans = await planFormTasks(model, { ...input, input: lookup }, signal, 5, 'generated');
    expect(model.names).toEqual(['catalogue_extract', 'customer_plan_v2']);
    expect(plans[1]?.bindings).toEqual([binding]);
  });
  it('extracts a named work, keeping catalogue keys out of model control', async () => {
    const model = scripted([
      { ...filters, eventQuery: null, artistName: '齐白石', name: '有余图' },
    ]);
    const [plan] = await planFormTasks(
      model,
      { ...input, input: '请查一下齐白石的《有余图》详情' },
      signal,
      5,
      'generated',
    );
    expect(plan?.arguments.lot).toEqual({ mode: 'detail', artistName: '齐白石', title: '有余图' });
    expect(plan?.selectedLot).toBeUndefined();
  });
  it('does not take a shortcut for an explicit booking condition', async () => {
    const model = scripted([{ tasks: [auction, policy] }]);
    await planFormTasks(
      model,
      { ...input, input: lookup + '查不到就帮我预约。' },
      signal,
      5,
      'generated',
    );
    expect(model.names).toEqual(['customer_plan_v2']);
  });
});
