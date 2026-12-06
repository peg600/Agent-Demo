import { z } from 'zod';
import { AgentError, bounded } from '../agent/errors.js';

const scoresSchema = z
  .array(z.object({ index: z.number().int().nonnegative(), score: z.number().min(0).max(1) }))
  .max(10);
type Score = z.infer<typeof scoresSchema>[number];

export interface KnowledgeReranker {
  rank(question: string, texts: string[], signal: AbortSignal): Promise<Score[]>;
}

export const crossEncoderTimeoutMs = 600;

export function createKnowledgeReranker(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch,
): KnowledgeReranker | undefined {
  const mode = env.RERANK_MODE?.trim() || 'cross_encoder';
  if (mode === 'none') return undefined;
  // Existing environments may still use the previous names. They select the new strategy.
  if (!['cross_encoder', 'model', 'openai'].includes(mode))
    throw new AgentError('AGENT_CONFIG', '重排配置无效。');
  const base = z
    .url({ protocol: /^https?$/ })
    .safeParse(env.RERANK_BASE_URL?.trim() || 'http://127.0.0.1:8082');
  if (!base.success) throw new AgentError('AGENT_CONFIG', '重排服务地址无效。');
  const url = new URL(base.data);
  if (url.username || url.password || url.search || url.hash)
    throw new AgentError('AGENT_CONFIG', '重排服务地址无效。');
  url.pathname = `${url.pathname.replace(/\/$/, '')}/rerank`;

  return {
    rank(question, texts, signal) {
      return bounded(signal, crossEncoderTimeoutMs, async (requestSignal) => {
        const response = await fetcher(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: question, texts, truncate: true, raw_scores: false }),
          redirect: 'error',
          signal: requestSignal,
        });
        if (!response.ok) throw new AgentError('RERANK_UNAVAILABLE', '重排服务暂不可用。');
        const scores = scoresSchema.parse(await response.json());
        if (
          scores.length !== texts.length ||
          new Set(scores.map(({ index }) => index)).size !== texts.length ||
          scores.some(({ index }) => index >= texts.length)
        )
          throw new AgentError('RERANK_OUTPUT', '重排服务返回无效结果。');
        return scores.sort((a, b) => b.score - a.score || a.index - b.index);
      });
    },
  };
}
