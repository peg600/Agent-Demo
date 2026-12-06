import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createKnowledgeRetriever,
  normalizeRetrieval,
  sourceManifestSchema,
  type KnowledgeChunk,
} from './ragflow.js';
import { createStructuredModel, type StructuredModel } from './deepseek.js';
import type { KnowledgeReranker } from './tei-reranker.js';
import {
  answerFastKnowledge,
  answerKnowledge,
  validateGroundedAnswer,
} from '../tools/knowledge.js';

const now = new Date('2026-11-27T12:00:00Z');
const source = {
  documentId: 'doc',
  datasetId: 'dataset',
  title: 'demo',
  version: 'v1',
  url: null,
  approved: true,
  effectiveAt: '2026-11-27T00:00:00Z',
  expiresAt: '2027-11-27T00:00:00Z',
};
const rawChunk = {
  id: 'chunk',
  document_id: 'doc',
  dataset_id: 'dataset',
  content: '演示内容',
  similarity: 0.8,
};
const payload = (chunks = [rawChunk]) => ({ code: 0, data: { chunks } });
const chunk: KnowledgeChunk = {
  id: 'chunk',
  documentId: 'doc',
  title: 'demo',
  version: 'v1',
  url: null,
  excerpt: 'test',
  text: 'test',
  score: 0.8,
};
const signal = () => new AbortController().signal;

function rankingFixture(ranking = ['chunk'], alternateDocument = 'alternate-doc') {
  const alternate = { ...chunk, id: 'alternate', documentId: alternateDocument, text: 'alternate' };
  const model: StructuredModel = {
    async generate<T>(name: string, schema: z.ZodType<T>, _system: string, input: unknown) {
      if (name === 'knowledge_ranking') return schema.parse({ ids: ranking });
      const { evidence } = z
        .object({ evidence: z.array(z.object({ id: z.string() })).min(1) })
        .parse(input);
      return schema.parse({ answer: 'grounded', citationIds: [evidence[0]!.id] });
    },
  };
  const generate = vi.spyOn(model, 'generate');
  const rank = vi.fn<KnowledgeReranker['rank']>();
  return {
    generate,
    rank,
    answer: (deadlineAt?: number, requestSignal = signal()) =>
      answerKnowledge(
        'question',
        [],
        model,
        { retrieve: async () => [chunk, alternate] },
        requestSignal,
        { reranker: { rank }, deadlineAt },
      ),
  };
}

describe('knowledge evidence and adapter boundaries', () => {
  it('accepts only approved, current mapped sources and relevant chunks from the configured dataset', () => {
    expect(normalizeRetrieval(payload(), { sources: [source] }, ['dataset'], now)).toHaveLength(1);
    for (const changed of [
      { ...source, approved: false },
      { ...source, expiresAt: now.toISOString() },
      { ...source, effectiveAt: '2028-01-01T00:00:00Z' },
      { ...source, datasetId: 'other' },
    ]) {
      expect(normalizeRetrieval(payload(), { sources: [changed] }, ['dataset'], now)).toEqual([]);
    }
    expect(
      normalizeRetrieval(
        payload([{ ...rawChunk, similarity: 0.1 }]),
        { sources: [source] },
        ['dataset'],
        now,
      ),
    ).toEqual([]);
    expect(normalizeRetrieval(payload(), { sources: [] }, ['dataset'], now)).toEqual([]);
    expect(
      normalizeRetrieval(payload([rawChunk, rawChunk]), { sources: [source] }, ['dataset'], now),
    ).toHaveLength(1);
  });
  it('rejects HTTP-success business errors and malformed payloads', () => {
    for (const value of [
      { code: 102, data: { chunks: [] } },
      { code: 0 },
      { code: 0, data: { chunks: [{}] } },
    ]) {
      expect(() => normalizeRetrieval(value, { sources: [source] }, ['dataset'], now)).toThrow();
    }
  });
  it('validates timestamps by instant, rejects unsafe URLs and duplicate mappings', () => {
    expect(
      sourceManifestSchema.safeParse({
        sources: [
          {
            ...source,
            effectiveAt: '2026-11-27T08:00:00+08:00',
            expiresAt: '2026-11-27T01:00:00Z',
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      sourceManifestSchema.safeParse({ sources: [{ ...source, url: 'javascript:alert(1)' }] })
        .success,
    ).toBe(false);
    expect(sourceManifestSchema.safeParse({ sources: [source, source] }).success).toBe(false);
  });
  it('rejects fabricated citations and retains only selected evidence', () => {
    expect(
      validateGroundedAnswer({ answer: 'made up', citationIds: ['unknown'] }, [chunk]).answer,
    ).not.toBe('made up');
    expect(validateGroundedAnswer({ answer: 'test', citationIds: [] }, [chunk]).sources).toEqual(
      [],
    );
    expect(
      validateGroundedAnswer({ answer: 'test', citationIds: ['chunk', 'chunk'] }, [chunk]).sources,
    ).toHaveLength(1);
  });
  it('quotes the whole reviewed refund passage with its provenance and exceptions without generating policy', async () => {
    const clause = '仅适用于甲场。保证金七个工作日内退还；竞得者须先结清款项。';
    const policy = {
      ...chunk,
      title: '甲场须知',
      excerpt: '保证金七个工作日内退还。',
      text: clause,
    };
    const retrieval = { retrieve: async () => [policy] };
    const model = {
      generate: vi.fn(async () => {
        throw new Error('Unexpected model call for an extractive clause');
      }),
    } satisfies StructuredModel;
    for (const result of [
      await answerKnowledge('保证金什么时候退？', [], model, retrieval, signal()),
      await answerFastKnowledge('保证金什么时候退？', model, retrieval, signal()),
    ]) {
      expect(result.answer).toContain('仅适用于甲场。');
      expect(result.answer).toContain('保证金七个工作日内退还；竞得者须先结清款项。');
      expect(result.answer).toContain('甲场须知');
      expect(result.answer).not.toContain('请提供该场规则公告');
      expect(result.sources).toMatchObject([{ id: chunk.id, version: 'v1', excerpt: clause }]);
    }
    expect(model.generate).not.toHaveBeenCalled();
    // Matching the citation ID alone must not authorize a new scope or number.
    expect(
      validateGroundedAnswer(
        {
          answer: '所有场次的保证金一个工作日内退还。',
          citationIds: [chunk.id],
        },
        [policy],
      ),
    ).toMatchObject({ feedback: 'no_evidence', sources: [] });
    expect(
      validateGroundedAnswer({ answer: '所有场次均为一个工作日。', citationIds: [chunk.id] }, [
        policy,
      ]),
    ).toMatchObject({ feedback: 'no_evidence', sources: [] });
  });

  it('shows conflicting sources independently even if reranking drops one and the layout model fails', async () => {
    const first = { ...chunk, text: '甲场佣金为 10%。' };
    const second = { ...chunk, id: 'second', documentId: 'other', text: '乙场佣金为 15%。' };
    const model: StructuredModel = {
      async generate(name, schema) {
        expect(name).toBe('knowledge_ranking');
        return schema.parse({ ids: [first.id] });
      },
    };
    const reranker: KnowledgeReranker = {
      rank: async () => [
        { index: 0, score: 0.4 },
        { index: 1, score: 0.38 },
      ],
    };
    const conflict = await answerKnowledge(
      '我的佣金是多少？',
      [],
      model,
      {
        retrieve: async () => [first, second],
      },
      signal(),
      { reranker },
    );
    expect(conflict.sources.map((source) => source.id)).toEqual([first.id, second.id]);
    expect(conflict.answer).toContain(first.text);
    expect(conflict.answer).toContain(second.text);
    expect(conflict.answer).toContain('您想核对哪场');
    for (const text of ['本周开放预展。', '佣金细则。'.repeat(500)]) {
      await expect(
        answerKnowledge(
          '佣金是多少？',
          [],
          model,
          {
            retrieve: async () => [{ ...chunk, text }],
          },
          signal(),
        ),
      ).resolves.toMatchObject({ feedback: 'no_evidence', sources: [] });
    }
  });

  it('combines complementary clauses, including an exception without the keyword, and omits a different role', async () => {
    const rate = {
      ...chunk,
      text: '北京秋拍买方在 15 日内付清按落槌价的 16.5%，第 16 日起为 18%。',
      title: '买方佣金优惠计划',
    };
    const phase = {
      ...chunk,
      id: 'phase',
      title: '两阶段安排',
      text: '两阶段分别从各阶段结束日计算。买卖抵扣不适用。北京秋拍买方付清当期价款的优惠费率为 16.5%。',
    };
    const seller = {
      ...chunk,
      documentId: 'other',
      id: 'seller',
      title: '卖方须知',
      text: '卖方佣金依委托合同确定。',
    };
    const model: StructuredModel = {
      async generate(name, schema, _system, input) {
        expect(name).toBe('policy_evidence_layout');
        expect(input).toMatchObject({
          evidence: [{ sentences: [{ id: 1 }] }, { sentences: [{ id: 2 }, { id: 3 }, { id: 4 }] }],
        });
        return schema.parse({
          mode: 'combine',
          selected: [1, 2],

          followUp: 'none',
        });
      },
    };
    const result = await answerKnowledge(
      '北京秋拍买方佣金提前付清需要交多少？',
      [],
      model,
      { retrieve: async () => [rate, phase, seller] },
      signal(),
    );
    expect(result.answer).toContain(`费用标准：${rate.text} [1]`);
    expect(result.answer).toContain('期限与起算：两阶段分别从各阶段结束日计算。 [2]');
    expect(result.answer).toContain('例外情况：买卖抵扣不适用。 [2]');
    expect(result.answer.match(/16\.5%/gu)).toHaveLength(1);
    expect(result.answer).toContain('[1] 《买方佣金优惠计划》');
    expect(result.answer).toContain('[2] 《两阶段安排》');
    expect(result.sources.map((s) => s.id)).toEqual([rate.id, phase.id]);
  });

  it('renders an explicit comparison and asks only for the missing condition', async () => {
    const sources = [
      { ...chunk, title: '现场须知', text: '现场拍卖的保证金为 2 万元。' },
      { ...chunk, id: 'online', title: '即刻拍须知', text: '即刻拍的保证金为 500 元。' },
    ];
    const model: StructuredModel = {
      async generate(_name, schema) {
        return schema.parse({
          mode: 'separate',
          selected: [2, 1],

          followUp: 'channel',
        });
      },
    };
    const result = await answerKnowledge(
      '保证金要交多少？',
      [],
      model,
      { retrieve: async () => sources },
      signal(),
    );
    expect(result.answer).toContain(
      '《即刻拍须知》（v1）\n费用标准：即刻拍的保证金为 500 元。 [1]',
    );
    expect(result.answer).toContain(
      '《现场须知》（v1）\n费用标准：现场拍卖的保证金为 2 万元。 [2]',
    );
    expect(result.answer).toContain('您参加的是哪种拍卖方式');
  });

  it('answers a buyer early-payment question with one shared guide title and no seller fees even when the model is unavailable', async () => {
    const plan = {
      ...chunk,
      title: '北京买方佣金优惠计划',
      text: '北京买方在第 15 日内付清适用 16.5%，第 16 日起适用 18%。买卖抵扣不适用。',
    };
    const phase = { ...plan, id: 'phase', text: '两阶段分别从各自结束日起算。' };
    const seller = {
      ...chunk,
      id: 'seller',
      documentId: 'sellerDoc',
      url: 'https://www.cguardian.com/help-center/seller-guide?tabIndex=0',
      title: '藏品送拍指南',
      text: '须先由买家按规则付清价款，再向委托人支付扣除佣金的出售收益。',
    };
    const model: StructuredModel = {
      async generate() {
        throw Error('fixture outage');
      },
    };
    const result = await answerKnowledge(
      '北京秋拍买方佣金提前付清需要交多少？佣金费率、提前付清是否有优惠或滞纳规则是什么？',
      [],
      model,
      { retrieve: async () => [seller, phase, plan] },
      signal(),
    );
    expect(result.answer).toContain('16.5%');
    expect(result.answer).toContain('各自结束日起算');
    expect(result.answer).toContain('买卖抵扣不适用');
    expect(result.answer.match(/《北京买方佣金优惠计划》/gu)).toHaveLength(1);
    expect(result.answer).not.toMatch(/委托人|请提供|滞纳金/u);
    expect(result.sources.map((s) => s.id).sort()).toEqual(['chunk', 'phase']);
  });

  it.each([[1, 3], [1, 1], [1]])(
    'retains an alternative rate when layout selects invalid or incomplete evidence: %j',
    async (...indices) => {
      const selected = indices;
      const sources = [
        { ...chunk, text: '本场佣金为 10%。' },
        { ...chunk, id: 'other', text: '第二阶段佣金为 15%。' },
      ];
      const model: StructuredModel = {
        async generate(_name, schema) {
          return schema.parse({ mode: 'combine', selected, followUp: 'none' });
        },
      };
      const answer = await answerKnowledge(
        '佣金是多少？',
        [],
        model,
        { retrieve: async () => sources },
        signal(),
      );
      expect(answer.sources.map((s) => s.id)).toEqual(sources.map((s) => s.id));
      expect(answer.answer).not.toContain('请提供该场规则公告');
    },
  );

  it('propagates cancellation during policy layout instead of publishing a fallback', async () => {
    const controller = new AbortController();
    const model: StructuredModel = {
      async generate() {
        controller.abort();
        throw Error('stopped');
      },
    };
    await expect(
      answerKnowledge(
        '佣金是多少？',
        [],
        model,
        {
          retrieve: async () => [
            { ...chunk, text: '本场佣金为 10%。' },
            { ...chunk, id: 'other', text: '第二阶段佣金为 15%。' },
          ],
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
  });

  it('recovers a cited preview explanation from the guide without publishing incidental fees', () => {
    const clean = '准备参加线下拍卖，可以先在网上查图录，再去预展查验实物。';
    const guide = { ...chunk, text: clean + '办理竞买须签协议并交保证金。' };
    const result = validateGroundedAnswer(
      { answer: '预展供买家查验实物，申请竞买须交十万保证金。', citationIds: [chunk.id] },
      [guide],
      '拍卖预展是什么？',
    );
    expect(result.answer).toBe(clean);
    expect(result.sources).toMatchObject([{ id: chunk.id, excerpt: clean }]);
  });
  it('uses the cross-encoder ordering for a confident result without invoking DeepSeek reranking', async () => {
    const fixture = rankingFixture();
    fixture.rank.mockResolvedValue([
      { index: 1, score: 0.94 },
      { index: 0, score: 0.92 },
    ]);
    await expect(fixture.answer()).resolves.toMatchObject({ sources: [{ id: 'alternate' }] });
    expect(fixture.rank).toHaveBeenCalledExactlyOnceWith(
      'question',
      ['test', 'alternate'],
      expect.any(AbortSignal),
    );
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual(['grounded_answer']);
  });

  it.each([
    [0.42, 0.12],
    [0.71, 0.69],
  ])('uses one no-retry DeepSeek tiebreaker for scores %s and %s', async (best, next) => {
    const fixture = rankingFixture();
    fixture.rank.mockResolvedValue([
      { index: 1, score: best },
      { index: 0, score: next },
    ]);
    await expect(fixture.answer()).resolves.toMatchObject({ sources: [{ id: 'chunk' }] });
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual([
      'knowledge_ranking',
      'grounded_answer',
    ]);
    expect(fixture.generate.mock.calls[0]?.[5]).toMatchObject({ retryTransient: false });
  });

  it('does not resolve a close score within the same document through DeepSeek', async () => {
    const fixture = rankingFixture(undefined, chunk.documentId);
    fixture.rank.mockResolvedValue([
      { index: 1, score: 0.71 },
      { index: 0, score: 0.69 },
    ]);
    await expect(fixture.answer()).resolves.toMatchObject({ sources: [{ id: 'alternate' }] });
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual(['grounded_answer']);
  });

  it('skips either reranking stage when it would consume the final answer reserve', async () => {
    const fixture = rankingFixture();
    fixture.rank.mockResolvedValue([
      { index: 1, score: 0.42 },
      { index: 0, score: 0.12 },
    ]);
    await expect(fixture.answer(Date.now() + 4_200)).resolves.toMatchObject({
      sources: [{ id: 'chunk' }],
    });
    expect(fixture.rank).not.toHaveBeenCalled();
    await expect(fixture.answer(Date.now() + 5_000)).resolves.toMatchObject({
      sources: [{ id: 'alternate' }],
    });
    expect(fixture.rank).toHaveBeenCalledOnce();
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual([
      'grounded_answer',
      'grounded_answer',
    ]);
  });

  it('uses the original retrieval ranking on cross-encoder failure without invoking DeepSeek reranking', async () => {
    const fixture = rankingFixture();
    fixture.rank.mockRejectedValue(new Error('unavailable'));
    await expect(fixture.answer()).resolves.toMatchObject({ sources: [{ id: 'chunk' }] });
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual(['grounded_answer']);
  });

  it('retains the cross-encoder ranking if DeepSeek invents any candidate ID', async () => {
    const fixture = rankingFixture(['chunk', 'not-a-candidate']);
    fixture.rank.mockResolvedValue([
      { index: 1, score: 0.42 },
      { index: 0, score: 0.12 },
    ]);
    await expect(fixture.answer()).resolves.toMatchObject({ sources: [{ id: 'alternate' }] });
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual([
      'knowledge_ranking',
      'grounded_answer',
    ]);
  });

  it('times out slow DeepSeek reranking and still generates an answer from the cross-encoder ranking', async () => {
    vi.useFakeTimers();
    try {
      const fixture = rankingFixture();
      fixture.rank.mockResolvedValue([
        { index: 1, score: 0.42 },
        { index: 0, score: 0.12 },
      ]);
      fixture.generate.mockImplementationOnce(async () => new Promise(() => {}));
      const result = expect(fixture.answer()).resolves.toMatchObject({
        sources: [{ id: 'alternate' }],
      });
      await vi.advanceTimersByTimeAsync(1_500);
      await result;
      expect(fixture.generate.mock.calls[0]?.[4].aborted).toBe(true);
      expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual([
        'knowledge_ranking',
        'grounded_answer',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('halts answer generation on explicit cancellation or an empty DeepSeek rerank', async () => {
    const fixture = rankingFixture([]);
    const controller = new AbortController();
    fixture.rank.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('cancelled');
    });
    await expect(fixture.answer(undefined, controller.signal)).rejects.toMatchObject({
      code: 'RUN_CANCELLED',
    });
    expect(fixture.generate).not.toHaveBeenCalled();
    fixture.rank.mockResolvedValue([
      { index: 1, score: 0.42 },
      { index: 0, score: 0.12 },
    ]);
    await expect(fixture.answer()).resolves.toMatchObject({ feedback: 'no_evidence', sources: [] });
    expect(fixture.generate.mock.calls.map(([name]) => name)).toEqual(['knowledge_ranking']);
  });
  it('fails closed before any network call when model or knowledge configuration is absent', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      createKnowledgeRetriever({}, fetcher).retrieve('question', signal()),
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_NOT_CONFIGURED' });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      createStructuredModel({}).generate(
        'test',
        z.object({ text: z.string() }),
        'system',
        {},
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'MODEL_NOT_CONFIGURED' });
  });
});
