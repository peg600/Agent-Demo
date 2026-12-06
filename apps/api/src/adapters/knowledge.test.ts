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
      expect(result.answer).toContain(clause);
      expect(result.answer).toContain('甲场须知');
      expect(result.answer).toContain('提供该场规则公告');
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

  it('asks for the applicable notice when the reranker drops a conflicting clause, and declines irrelevant or clipped clauses', async () => {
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
    expect(conflict).toMatchObject({ feedback: 'no_evidence', sources: [] });
    expect(conflict.answer).not.toMatch(/10%|15%/u);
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
