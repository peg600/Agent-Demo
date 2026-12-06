import { describe, expect, it, vi } from 'vitest';
import { createKnowledgeReranker } from './tei-reranker.js';

const texts = ['拍卖会结束后退还保证金', '展览周六开放'];
const query = '保证金什么时候退？';

describe('TEI cross-encoder protocol', () => {
  it('requests bounded paired scoring and orders the complete normalized result by score', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json([
        { index: 1, score: 0.02 },
        { index: 0, score: 0.94 },
      ]),
    );
    const reranker = createKnowledgeReranker({}, fetcher)!;

    await expect(reranker.rank(query, texts, new AbortController().signal)).resolves.toEqual([
      { index: 0, score: 0.94 },
      { index: 1, score: 0.02 },
    ]);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      new URL('http://127.0.0.1:8082/rerank'),
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        body: JSON.stringify({ query, texts, truncate: true, raw_scores: false }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([
    [
      'duplicate',
      [
        { index: 0, score: 0.9 },
        { index: 0, score: 0.1 },
      ],
    ],
    [
      'out-of-range',
      [
        { index: 0, score: 0.9 },
        { index: 2, score: 0.1 },
      ],
    ],
    ['missing', [{ index: 0, score: 0.9 }]],
    [
      'non-normalized',
      [
        { index: 0, score: 3 },
        { index: 1, score: 0.1 },
      ],
    ],
    [
      'non-numeric',
      [
        { index: 0, score: 0.9 },
        { index: 1, score: '0.1' },
      ],
    ],
  ])('rejects a %s score vector', async (_label, scores) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(scores));
    await expect(
      createKnowledgeReranker({}, fetcher)!.rank(query, texts, new AbortController().signal),
    ).rejects.toThrow();
  });

  it('aborts the HTTP request after 600 ms and preserves caller cancellation', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Promise(() => {}));
      const reranker = createKnowledgeReranker({}, fetcher)!;
      const controller = new AbortController();
      const timedOut = expect(reranker.rank(query, texts, controller.signal)).rejects.toMatchObject(
        {
          code: 'TOOL_TIMEOUT',
        },
      );
      await vi.advanceTimersByTimeAsync(599);
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await timedOut;
      expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

      const cancelled = expect(
        reranker.rank(query, texts, controller.signal),
      ).rejects.toMatchObject({
        code: 'RUN_CANCELLED',
      });
      controller.abort();
      await cancelled;
      expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports disabling reranking and treats legacy model settings as the same cross-encoder strategy', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(null, { status: 503 }));
    expect(createKnowledgeReranker({ RERANK_MODE: 'none' }, fetcher)).toBeUndefined();
    for (const mode of ['cross_encoder', 'model', 'openai'])
      await expect(
        createKnowledgeReranker({ RERANK_MODE: mode }, fetcher)!.rank(
          query,
          texts,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'RERANK_UNAVAILABLE' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
