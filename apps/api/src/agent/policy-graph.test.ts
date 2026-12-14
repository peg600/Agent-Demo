import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { StructuredModel } from '../adapters/deepseek.js';
import {
  createKnowledgeRetriever,
  type KnowledgeChunk,
  type KnowledgeRetriever,
  type PolicyScope,
} from '../adapters/ragflow.js';
import { AgentError } from './errors.js';
import type { AgentTask } from './planner.js';
import { executePolicy } from './policy-graph.js';
import type { RuntimeOptions } from './ports.js';
import { domainAnswerSchema } from './protocol.js';

const signal = new AbortController().signal;
const model: StructuredModel = {
  async generate(name, schema) {
    if (name !== 'policy_evidence_layout') throw new Error('No generated text expected');
    return schema.parse({ mode: 'combine', selected: [1], followUp: 'none' });
  },
};
const task: AgentTask = {
  taskId: 'policy',
  type: 'knowledge',
  schemaVersion: 2,
  question: '这些专场的保证金是多少？',
  arguments: {
    q: null,
    city: null,
    category: null,
    status: null,
    dateFrom: null,
    dateTo: null,
    recommend: false,
  },
  dependsOn: ['catalogue'],
  bindings: [{ fromTask: 'catalogue', select: 'sessionScopes', as: 'scope' }],
};
function scope(id: number): PolicyScope {
  return { kind: 'session', eventId: 'demo-event', sessionId: 'demo-session-' + id };
}
function upstream(count: number, ambiguous = false) {
  return {
    ...domainAnswerSchema.parse({
      taskId: 'catalogue',
      schemaVersion: 2,
      answer: '错误金额999999元',
      sources: [],
      outcome: ambiguous ? 'need_clarification' : 'answered',
      data: {
        kind: 'session_list',
        mode: 'list',
        total: count,
        ...(ambiguous && { ambiguous }),
        sessions: Array.from({ length: count }, (_, i) => ({
          eventId: 'demo-event',
          sessionId: scope(i).sessionId,
          title: '专场' + i,
          sourceUrl: null,
        })),
      },
    }),
    question: '拍场',
  };
}
function chunk(id: string, text: string, scope?: PolicyScope): KnowledgeChunk {
  return {
    id,
    documentId: 'doc',
    title: '竞买须知',
    version: 'v1',
    text,
    excerpt: text,
    url: null,
    score: 0.92,
    ...(scope && { scope }),
  };
}
function run(retriever: KnowledgeRetriever, options: RuntimeOptions = { signal }, count = 1) {
  return executePolicy({ model, retriever }, task, [upstream(count)], options);
}
function general(question: string, retriever: KnowledgeRetriever) {
  return executePolicy(
    { model, retriever },
    { ...task, question, dependsOn: [], bindings: [] },
    [],
    { signal },
  );
}

describe('bounded policy graph', () => {
  it('keeps verified pickup materials without asking for optional layout near the deadline', async () => {
    const generate = vi.fn(async () => {
      throw new Error('No time for optional layout');
    });
    const current = vi.fn(async () => true);
    const result = await executePolicy(
      {
        model: { generate },
        retriever: {
          retrieve: async () => [
            chunk('material', '若委托他人代领，须提交双方签署的提货授权书和代理人证件。'),
            chunk('download', '请在官网查阅提货授权书。'),
          ],
          current,
        },
      },
      { ...task, question: '委托他人代领拍品需要什么材料？', dependsOn: [], bindings: [] },
      [],
      { signal, responseDeadlineAt: Date.now() + 3000 },
    );
    expect(generate).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ outcome: 'answered' });
    expect(result.answer).toContain('提货授权书和代理人证件');
    expect(result.sources.some((source) => source.id === 'material')).toBe(true);
  });

  it('uses a different query without releasing the bound session or accepting an event-wide amount', async () => {
    const retrieve = vi.fn<KnowledgeRetriever['retrieve']>(async (question, _signal, target) => {
      const other = chunk('other', '保证金为9999元。', scope(1));
      return [
        other,
        { ...other, scope: { kind: 'event', eventId: 'demo-event' } },
        ...(question.includes('缴纳标准') ? [chunk('right', '竞买保证金为500元。', target)] : []),
      ];
    });
    const reserve = vi.fn(async () => true);
    const result = await run(
      { retrieve },
      { signal, runtime: { reserve, owner: { kind: 'chat', runId: 'r', taskId: 'policy' } } },
    );
    expect(result).toMatchObject({ outcome: 'answered', sources: [{ id: 'right' }] });
    expect(result.answer).toContain('500元');
    expect(result.answer).not.toContain('9999');
    expect(retrieve.mock.calls.map((c) => c[2])).toEqual([scope(0), scope(0)]);
    const questions = retrieve.mock.calls.map((c) => c[0]);
    expect(questions[1]).toContain(questions[0]);
    expect(new Set(questions).size).toBe(2);
    expect(reserve).toHaveBeenCalledTimes(2);
  });
  it('protects the first pass for every session and gives each unresolved session one expansion first', async () => {
    const retrieve = vi.fn<KnowledgeRetriever['retrieve']>(async () => []);
    expect(await run({ retrieve }, { signal }, 3)).toMatchObject({
      outcome: 'insufficient_evidence',
    });
    expect(retrieve.mock.calls.map((c) => c[2])).toEqual([
      scope(0),
      scope(1),
      scope(2),
      scope(0),
      scope(1),
    ]);
    retrieve.mockClear();
    await run({ retrieve });
    expect(new Set(retrieve.mock.calls.map((c) => c[0])).size).toBe(3);
    retrieve.mockClear();
    await run({ retrieve }, { signal, responseDeadlineAt: Date.now() + 2500 });
    expect(retrieve).toHaveBeenCalledTimes(1);
  });
  it('does not convert ambiguous catalogue candidates to a selection', async () => {
    const retrieve = vi.fn(async () => []);
    expect(
      await executePolicy({ model, retriever: { retrieve } }, task, [upstream(2, true)], {
        signal,
      }),
    ).toMatchObject({
      outcome: 'need_clarification',
      sources: [],
      data: { selection: 'ambiguous', coverage: [] },
    });
    expect(retrieve).not.toHaveBeenCalled();
  });
  it('adds matching neighbouring text and rejects a different document, session or version', async () => {
    const anchor = chunk('anchor', '保证金按上述标准缴纳，仅限当日场次。', scope(0));
    const context = vi.fn<NonNullable<KnowledgeRetriever['context']>>(async () => {
      const wrong = chunk('other', '保证金为9999元。', scope(0));
      return [
        { ...wrong, documentId: 'other' },
        { ...wrong, version: 'v3' },
        { ...wrong, scope: scope(1) },
        chunk('selected', '保证金为700元。', scope(0)),
      ];
    });
    const result = await run({ retrieve: async () => [anchor], context });
    expect(context).toHaveBeenCalledExactlyOnceWith(anchor, expect.any(AbortSignal), scope(0));
    expect(result.answer).toContain('700元');
    expect(result.answer).toContain('仅限当日');
    expect(result.answer).not.toContain('9999');
    expect(result.sources.map((s) => s.id)).toEqual(['anchor', 'selected']);
  });
  it('does not use a clause with an unresolved antecedent or a separate commission as proof of a deposit', async () => {
    const unresolved = chunk('anchor', '按上述条件，保证金为800元。', scope(0));
    const other = chunk('other', '保证金另计，佣金为1500元。', scope(0));
    expect(
      await run({ retrieve: async () => [unresolved, other], context: async () => [] }),
    ).toMatchObject({ outcome: 'insufficient_evidence', sources: [] });
  });
  it('does not treat an unrelated adjacent address as a missing condition', async () => {
    const anchor = chunk('anchor', '按前款条件，保证金为700元。', scope(0));
    const context = async () => [chunk('neighbour', '地址为演示中心。', scope(0))];
    const result = await run({ retrieve: async () => [anchor], context });
    expect(result).toMatchObject({ outcome: 'insufficient_evidence', sources: [] });
    expect(result.answer).not.toContain('700');
  });
  it('normalizes currency grouping before comparing two quoted amounts', async () => {
    const result = await run({
      retrieve: async () => [
        chunk('one', '本场保证金为20,000元。', scope(0)),
        { ...chunk('two', '本场保证金为2万元。', scope(0)), documentId: 'doc2' },
      ],
    });
    expect(result).toMatchObject({ outcome: 'answered' });
    expect(result.answer).toContain('20,000元');
  });
  it('keeps two conflicting amounts even if the model selects one', async () => {
    const result = await run({
      retrieve: async () => [
        chunk('one', '本场保证金为1000元。', scope(0)),
        { ...chunk('two', '本场保证金为2000元。', scope(0)), documentId: 'doc2', title: '新须知' },
      ],
    });
    expect(result).toMatchObject({ outcome: 'partial', data: { conflict: true } });
    expect(result.answer).toContain('1000元。 [1]');
    expect(result.answer).toContain('2000元。 [2]');
    expect(result.answer).toContain('暂时无法确认');
  });
  it.each([
    ['线上竞买保证金是多少？', '仅限线下现场拍卖，保证金为50000元。'],
    ['一般可以委托提货吗？', '个人可委托他人代为竞价。'],
    ['竞买保证金什么时候退？', '如您多付了拍品款，超付部分将于7个工作日内退款。'],
    ['竞买保证金什么时候退？', '本次保证金可以退回，具体日期另行通知。'],
  ])('rejects a superficially related passage for %s', async (question, text) => {
    const result = await general(question, { retrieve: async () => [chunk('other', text)] });
    expect(result).toMatchObject({ outcome: 'insufficient_evidence', sources: [] });
    expect(result.answer).not.toContain(text);
  });
  it('preserves competing amounts written with thousands separators', async () => {
    const result = await run({
      retrieve: async () => [
        chunk('one', '本场保证金为50,000元。', scope(0)),
        { ...chunk('two', '本场保证金为100,000元。', scope(0)), documentId: 'doc2' },
      ],
    });
    expect(result).toMatchObject({ outcome: 'partial', data: { conflict: true } });
    expect(result.answer).toContain('50,000元');
    expect(result.answer).toContain('100,000元');
  });
  it('retains buyer and channel restrictions in all supplementary queries', async () => {
    const retrieve = vi.fn<KnowledgeRetriever['retrieve']>(async () => [
      { ...chunk('seller', '卖方佣金为28%。'), title: '卖方须知' },
      { ...chunk('online', '买方佣金为20%。'), title: '网络拍卖须知' },
    ]);
    const q = '线下买方佣金是多少？';
    expect(await general(q, { retrieve })).toMatchObject({
      outcome: 'insufficient_evidence',
      sources: [],
    });
    expect(retrieve.mock.calls.every(([query]) => query.startsWith(q))).toBe(true);
  });
  it('does not infer permission from silence about delegated pickup', async () => {
    const retrieve = async () => [chunk('info', '提货时间为周一至周五。')];
    expect(await general('一般可以委托提货吗？', { retrieve })).toMatchObject({
      outcome: 'insufficient_evidence',
      sources: [],
    });
  });
  it('propagates tool outages, cancellation, deadline and exhausted leases rather than reporting no evidence', async () => {
    const failure = new AgentError('RETRIEVAL_UNAVAILABLE', 'offline', true);
    const retrieve = vi
      .fn<KnowledgeRetriever['retrieve']>()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(failure);
    await expect(run({ retrieve })).rejects.toMatchObject({
      code: 'RETRIEVAL_UNAVAILABLE',
      retryable: true,
    });
    expect(retrieve).toHaveBeenCalledTimes(2);
    retrieve.mockClear();
    const controller = new AbortController();
    retrieve.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(run({ retrieve }, { signal: controller.signal })).rejects.toMatchObject({
      code: 'RUN_CANCELLED',
    });
    expect(retrieve).toHaveBeenCalledTimes(1);
    retrieve.mockClear();
    await expect(
      run({ retrieve }, { signal, responseDeadlineAt: Date.now() - 1 }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(
      run(
        { retrieve },
        {
          signal,
          runtime: {
            owner: { kind: 'chat', runId: 'r', taskId: 'policy' },
            reserve: async () => false,
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXHAUSTED' });
    expect(retrieve).not.toHaveBeenCalled();
  });
  it('suppresses evidence invalidated while the answer was being formed', async () => {
    const result = await run({
      retrieve: async () => [chunk('valid', '保证金为450元。', scope(0))],
      current: async () => false,
    });
    expect(result).toMatchObject({ outcome: 'insufficient_evidence', sources: [] });
    expect(result.answer).not.toContain('450');
  });
});

describe('verified context from the fixed guide snapshot', () => {
  it('binds the exact anchor to an approved source and drops the context after expiration', async () => {
    const filename = join(tmpdir(), 'gard-policy-' + randomUUID() + '.json');
    const data = JSON.parse(
      await readFile(
        new URL('../../../../knowledge/guardian-2026-12-06.json', import.meta.url),
        'utf8',
      ),
    );
    const doc = data.documents.find((row: { title: string }) => row.title.startsWith('提货说明'));
    const source = {
      documentId: 'doc',
      datasetId: 'data',
      title: doc.title,
      url: doc.url,
      approved: true,
      version: '官网核对-2026-12-06',
      effectiveAt: '2020-01-01T00:00:00Z',
      expiresAt: '2099-01-01T00:00:00Z',
    };
    const save = async () => writeFile(filename, JSON.stringify({ sources: [source] }));
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        code: 0,
        data: {
          chunks: [
            {
              id: 'anchor',
              dataset_id: 'data',
              document_id: 'doc',
              content: doc.chunks[0],
              similarity: 0.91,
            },
          ],
        },
      }),
    );
    try {
      await save();
      const retriever = createKnowledgeRetriever(
        {
          RAGFLOW_API_KEY: 'fixture',
          RAGFLOW_DATASET_IDS: 'data',
          KNOWLEDGE_SOURCES_PATH: filename,
        },
        fetcher,
      );
      const [anchor] = await retriever.retrieve('代领', signal);
      const context = await retriever.context!(anchor!, signal);
      expect(context).toMatchObject([
        { documentId: 'doc', text: doc.chunks[1], version: source.version },
      ]);
      expect(await retriever.context!({ ...anchor!, text: '伪造文本' }, signal)).toEqual([]);
      expect(await retriever.context!({ ...anchor!, version: 'different' }, signal)).toEqual([]);
      expect(await retriever.context!(anchor!, signal, scope(0))).toEqual([]);
      const result = await general('一般可以委托提货吗？', retriever);
      expect(result.answer).toContain('提货授权书');
      expect(result.sources.some((s) => s.id === context[0]!.id)).toBe(true);
      source.expiresAt = '2020-01-02T00:00:00Z';
      await save();
      expect(await retriever.context!(anchor!, signal)).toEqual([]);
      expect(await retriever.current!(result.sources, signal)).toBe(false);
      expect(await retriever.retrieve('代领', signal)).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      await unlink(filename);
    }
  });
});
