import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { MemorySaver } from '@langchain/langgraph';
import { fixtureAuctions } from '../../evals/lib/fixtures.js';
import { createCheckpointedEngine } from './engine.js';
import {
  orderedTasks,
  orderedFormTasks,
  planTasks,
  planFormTasks,
  type AgentTask,
} from './planner.js';
import { synthesize, buildSynthesis } from './synthesis.js';
import { domainAnswerSchema } from './protocol.js';
import { executePolicy } from './policy-graph.js';
import { executeReadTask } from './read-task.js';
import type { StructuredModel } from '../adapters/deepseek.js';
import type { RuntimeOptions } from './ports.js';
import { continuationRequest } from './continuation.js';
import { autumnSample } from '../../../ingestion/src/lots-sample.js';

const args = {
  q: null,
  city: null,
  category: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const a: AgentTask = {
  taskId: 'a',
  type: 'auction',
  dependsOn: [],
  question: '查专场',
  arguments: args,
};
const b: AgentTask = {
  taskId: 'b',
  type: 'knowledge',
  question: '这些专场的保证金',
  arguments: args,
  dependsOn: ['a'],
};
const binding = { fromTask: 'a', select: 'sessionScopes', as: 'scope' };
const input = {
  conversationId: 'session',
  runId: 'run',
  input: '请查专场及对应保证金',
  history: [],
};
const signal = new AbortController().signal;

describe('P1-02 protocol and execution limits', () => {
  for (const mode of ['read_only', 'standard'] as const) {
    it(
      mode +
        ' rejects hidden writes, unsafe bindings, unknown fields, bad identifiers and cycles before tool execution',
      async () => {
        const parse = mode === 'standard' ? orderedFormTasks : orderedTasks;
        const invalid = [
          [{ ...a, taskId: '__proto__' }],
          [{ ...a, dependsOn: ['b'] }, b],
          [{ ...a, dependsOn: ['missing'] }],
          [{ ...a, arguments: { ...args, index: 'unsafe' } }],
          [{ ...a, bindings: [binding] }],
          [
            { ...a, schemaVersion: 2 },
            { ...b, schemaVersion: 2, bindings: [{ ...binding, fromTask: 'another' }] },
          ],
          [
            { ...a, schemaVersion: 2 },
            { ...b, schemaVersion: 2, bindings: [{ ...binding, select: 'contacts' }] },
          ],
          [
            { ...a, schemaVersion: 2 },
            { ...b, schemaVersion: 2, bindings: [{ ...binding, path: 'author' }] },
          ],
          [{ ...a, schemaVersion: 2, visibility: 'internal' }],
          [{ ...a, schemaVersion: 2, selectedLot: { lotId: 'x', recordVersion: 'y' } }],
          [{ ...a, type: 'synthesis', combine: { catalogue: 'unknown', channel: 'online' } }],
        ];
        const retrieve = vi.fn(async () => []);
        const auctions = fixtureAuctions([]);
        const search = vi.spyOn(auctions, 'listSessions');
        for (const [i, tasks] of invalid.entries()) {
          expect(() => parse({ tasks })).toThrow();
          const engine = createCheckpointedEngine({
            model: {
              async generate<T>(_name: string, schema: z.ZodType<T>) {
                return schema.parse({ tasks });
              },
            },
            retriever: { retrieve },
            auctions,
            checkpointer: new MemorySaver(),
          });
          const result = await engine.execute(
            { ...input, executionMode: mode, runId: mode + i },
            { signal, emit: async () => {} },
          );
          expect(result).toMatchObject({ sources: [], feedback: 'feedback' });
        }
        expect(retrieve).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
      },
    );
  }
});
describe('P2-04 constrained continuation', () => {
  it('recognizes only an explicit, single follow-up and never assumes the first selection', async () => {
    const model = {
      async generate<T>(): Promise<T> {
        throw Error('unexpected planner call');
      },
    };
    const venue = await planFormTasks(
      model,
      { ...input, input: '请查中国嘉德2026年秋拍的“大观”专场详情，在哪个拍卖厅？' },
      signal,
      5,
      'generated',
    );
    expect(venue).toMatchObject([
      {
        type: 'auction',
        arguments: { eventQuery: '2026年秋季拍卖会', intent: 'session_detail', q: '大观' },
        dependsOn: [],
      },
    ]);
    const request = { ...input, input: '它的规则' };
    expect((await planTasks(model, request, signal, 5, new Date()))[0]?.type).toBe('clarify');
    const reference = {
      args: { ...args, intent: 'session_detail' as const, q: '书画专场' },
      sessionId: 'demo-s',
      eventId: 'demo-e',
    };
    const tasks = await planFormTasks(model, { ...request, reference }, signal, 5, 'generated');
    expect(tasks[0]).toMatchObject({
      selectedSession: 'demo-s',
      selectedEvent: 'demo-e',
      visibility: 'internal',
    });
    expect(tasks[1]?.bindings).toEqual([{ ...binding, fromTask: 'reference' }]);
    expect(continuationRequest('这场的佣金是多少，另外帮我预约')).toBeUndefined();
    expect(continuationRequest('第2件的来源')).toMatchObject({ index: 1, kind: 'lot' });
    expect(continuationRequest('下一页')).toEqual({ kind: 'page', page: 'next' });
    expect(continuationRequest('我想给第二件重新命名')).toBeUndefined();
  });
});
describe('P5-04 scoped recommendations', () => {
  it('abstains on a denial, missing grant, conditions or wrong channel, and retains evidence for explicit permissions', async () => {
    const { rows } = await autumnSample();
    const { eventId, sessionId, lotId, itemCode, title, artistName, sourceUrl } = rows[0]!;
    const lot = {
      eventId,
      sessionId,
      lotId,
      itemCode,
      title,
      artistName,
      sourceUrl,
      recordVersion: 'a'.repeat(64),
    };
    const scope = { eventId, sessionId, title: '甲专场', sourceUrl: null };
    const plan = buildSynthesis(
      [{ ...a, schemaVersion: 2, arguments: { ...args, lot: { mode: 'recommend' } } }],
      '推荐适合网络竞投的拍品并说明流程',
      false,
    );
    const synthesis = plan.find((t) => t.type === 'synthesis')!;
    expect(orderedTasks({ tasks: plan })).toContainEqual(synthesis);
    expect(plan[0]!.visibility).toBe('internal');
    const base = { answer: '模型声称可以参与', schemaVersion: 2, outcome: 'answered' };
    const candidates = domainAnswerSchema.parse({
      ...base,
      taskId: 'a',
      data: {
        kind: 'session_list',
        mode: 'recommend',
        total: null,
        sessions: [scope],
        lots: [lot],
      },
      sources: [],
    });
    for (const [excerpt, accepted] of [
      ['本专场允许网络竞投。', true],
      ['本专场不允许网络竞投。', false],
      ['本专场允许电话竞投。', false],
      ['本专场允许网络竞投，但此拍品除外。', false],
      ['未提及竞投要求。', false],
    ] as const) {
      const source = {
        id: 'clause',
        documentId: 'policy',
        title: '甲',
        url: null,
        version: '1',
        excerpt,
      };
      const terms = domainAnswerSchema.parse({
        ...base,
        taskId: synthesis.combine!.policy,
        data: {
          kind: 'policy',
          coverage: [
            {
              scope,
              lotIds: [lotId],
              lotSources: [{ lotId, sourceIds: ['clause'] }],
              sourceIds: ['clause'],
            },
          ],
        },
        sources: [source],
      });
      const inputs = [
        { ...candidates, question: '候选' },
        { ...terms, question: '适用规则' },
      ];
      const answer = synthesize(synthesis, inputs, accepted ? [0] : []);
      if (!accepted) expect(() => synthesize(synthesis, inputs, [0])).toThrow();
      expect(answer.answer.includes('已核实支持网络参与')).toBe(accepted);
      expect(answer.answer.includes(sourceUrl)).toBe(accepted);
      expect(answer.sources).toEqual(accepted ? [source] : []);
      expect(answer.answer).not.toContain(base.answer);
    }
  });
  it.each([
    ['online', '网络', false],
    ['online', '网络', true],
    ['phone', '电话', false],
    ['phone', '电话', true],
  ] as const)(
    'requires full chapter coverage and a bounded synthesis choice for %s (denial=%s %s)',
    async (channel, label, denial) => {
      const { rows } = await autumnSample();
      const { eventId, sessionId, lotId, itemCode, title, artistName, sourceUrl } = rows[0]!;
      const lot = {
        eventId,
        sessionId,
        lotId,
        itemCode,
        title,
        artistName,
        sourceUrl,
        recordVersion: 'a'.repeat(64),
      };
      const scope = { eventId, sessionId, title: '书画专场', sourceUrl: null };
      const plan = orderedTasks({
        tasks: buildSynthesis(
          [{ ...a, schemaVersion: 2, arguments: { ...args, lot: { mode: 'recommend' } } }],
          '推荐适合' + label + '竞投的拍品',
          false,
        ),
      });
      const policy = plan.find((t) => t.type === 'knowledge')!;
      const synthesis = plan.find((t) => t.type === 'synthesis')!;
      const candidates = {
        ...domainAnswerSchema.parse({
          answer: '候选',
          schemaVersion: 2,
          outcome: 'answered',
          taskId: 'a',
          data: {
            kind: 'session_list',
            mode: 'recommend',
            total: null,
            sessions: [scope],
            lots: [lot],
          },
          sources: [],
        }),
        question: '候选',
      };
      const grant = '本专场允许' + label + '竞投。';
      const clause = {
        id: 'positive',
        documentId: 'chapter',
        title: '竞买须知',
        url: null,
        version: '1',
        excerpt: grant,
        text: grant,
        score: 0.8,
        chapter: '参与规则',
        scope: { kind: 'session' as const, eventId, sessionId, role: 'buyer' as const, channel },
      };
      const adverse = { ...clause, id: 'exception', text: '本专场不接受' + label + '竞投。' };
      const observations: string[] = [];
      const options = (taskId: string): RuntimeOptions => ({
        signal,
        runtime: {
          owner: { kind: 'chat', runId: 'test', taskId },
          reserve: async (kind) => {
            observations.push(taskId + ' ' + kind);
            return true;
          },
        },
      });
      const model: StructuredModel = {
        async generate(name, schema) {
          expect(name).toBe('supervisor_synthesis');
          return schema.parse({ selected: [0] });
        },
      };
      const terms = await executePolicy(
        {
          model,
          retriever: {
            async retrieve(_question, _signal, _scope, filters) {
              expect(filters).toMatchObject({ role: 'buyer', channel, lotIds: [lotId] });
              return [clause];
            },
            async chapter() {
              return denial ? [clause, adverse] : [clause];
            },
          },
        },
        policy,
        [candidates],
        options(policy.taskId),
      );
      expect(terms.sources.map((s) => s.excerpt)).toEqual(denial ? [grant, adverse.text] : [grant]);
      const answer = await executeReadTask(
        { model, retriever: { retrieve: vi.fn() }, auctions: fixtureAuctions([]) },
        synthesis,
        [candidates, { ...terms, taskId: policy.taskId, question: policy.question }],
        options(synthesis.taskId),
      );
      expect(answer.answer.includes('已核实支持' + label + '参与')).toBe(!denial);
      expect(answer.answer.includes(sourceUrl)).toBe(!denial);
      expect(observations).toEqual([
        policy.taskId + ' tool',
        policy.taskId + ' tool',
        ...(!denial ? [synthesis.taskId + ' model'] : []),
      ]);
    },
  );
  it.each(['general', 'online', 'phone', 'channel-denial', 'lot-exception'] as const)(
    'P5-04 a generic remote request checks concrete channel and item restrictions (%s)',
    async (scenario) => {
      const { rows } = await autumnSample();
      const { eventId, sessionId, lotId, itemCode, title, artistName, sourceUrl } = rows[0]!;
      const lot = {
        eventId,
        sessionId,
        lotId,
        itemCode,
        title,
        artistName,
        sourceUrl,
        recordVersion: 'a'.repeat(64),
      };
      const scope = { eventId, sessionId, title: '书画专场', sourceUrl: null };
      const plan = orderedTasks({
        tasks: buildSynthesis(
          [{ ...a, schemaVersion: 2, arguments: { ...args, lot: { mode: 'recommend' } } }],
          '不能到现场，推荐适合远程参与的拍品',
          false,
        ),
      });
      const policy = plan.find((t) => t.type === 'knowledge')!;
      const synthesis = plan.find((t) => t.type === 'synthesis')!;
      const candidates = {
        ...domainAnswerSchema.parse({
          answer: '候选',
          schemaVersion: 2,
          outcome: 'answered',
          taskId: 'a',
          data: {
            kind: 'session_list',
            mode: 'recommend',
            total: null,
            sessions: [scope],
            lots: [lot],
          },
          sources: [],
        }),
        question: '候选',
      };
      const channel = scenario === 'phone' ? ('phone' as const) : ('online' as const);
      const text = channel === 'online' ? '本专场允许网络竞投。' : '本专场允许电话竞投。';
      const general = {
        id: 'generic',
        documentId: 'general',
        title: '竞买须知',
        url: null,
        version: '1',
        excerpt: text,
        text,
        score: 0.8,
        scope: { kind: 'session' as const, eventId, sessionId },
      };
      const scoped = { ...general, id: 'scoped', scope: { ...general.scope, channel } };
      const checks: string[] = [];
      const model: StructuredModel = {
        async generate() {
          throw Error('no free-form selection allowed');
        },
      };
      const terms = await executePolicy(
        {
          model,
          retriever: {
            async retrieve(_query, _signal, target, filters) {
              expect(filters).toMatchObject({
                channel: target?.channel,
                role: 'buyer',
                lotIds: [lotId],
              });
              checks.push(String(target?.channel));
              if (!target?.channel || scenario === 'general' || target.channel !== channel)
                return [general];
              if (scenario === 'channel-denial')
                return [general, { ...scoped, text: '本专场不接受网络竞投。' }];
              if (scenario === 'lot-exception')
                return [
                  general,
                  scoped,
                  {
                    ...scoped,
                    id: 'lot',
                    scope: { ...scoped.scope, lotId },
                    text: '本拍品不接受网络竞投。',
                  },
                ];
              return [general, scoped];
            },
          },
        },
        policy,
        [candidates],
        { signal },
      );
      expect(checks).toEqual(['online', 'phone']);
      const inputs = [candidates, { ...terms, taskId: policy.taskId, question: policy.question }];
      const allowed = scenario === 'phone' || scenario === 'online';
      if (allowed) expect(synthesize(synthesis, inputs, [0]).answer).toContain(sourceUrl);
      else {
        expect(() => synthesize(synthesis, inputs, [0])).toThrow();
        expect(synthesize(synthesis, inputs).answer).toContain('待确认');
      }
    },
  );
});
