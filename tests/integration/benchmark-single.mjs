// A test-only, serial, single-agent baseline. A single model chooses all tools
// and submits the final answer. It has no task planner, subgraphs or write tools.
import { createRequire } from 'node:module';
import { createStructuredModel } from '../../apps/api/dist/adapters/deepseek.js';
import { createKnowledgeRetriever } from '../../apps/api/dist/adapters/ragflow.js';
import { createKnowledgeReranker } from '../../apps/api/dist/adapters/tei-reranker.js';
import { createAgentRuntime, defineTool } from '../../packages/agent-runtime/dist/index.js';
const { z } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('zod');

export function createAgentEngine(auctions) {
  const model = createStructuredModel();
  const retriever = createKnowledgeRetriever();
  const ranker = createKnowledgeReranker();
  return {
    async execute(input, opts) {
      const sources = [];
      const tools = [
        defineTool({
          name: 'search_sessions',
          roles: ['supervisor'],
          inputSchema: z.strictObject({
            city: z.string().nullable(),
            category: z.enum(['painting']).nullable(),
            q: z.string().nullable(),
          }),
          outputSchema: z.array(
            z.object({ title: z.string(), hall: z.string(), sessionId: z.string() }),
          ),
          async execute(args) {
            const { data } = await auctions.listSessions(
              {
                page: 1,
                pageSize: 5,
                sort: 'startAsc',
                ...Object.fromEntries(Object.entries(args).filter(([, v]) => v)),
              },
              new Date(),
            );
            return data.map((s) => ({ title: s.title, hall: s.hall, sessionId: s.id }));
          },
        }),
        defineTool({
          name: 'search_rules',
          roles: ['supervisor'],
          inputSchema: z.strictObject({
            question: z.string().trim().min(1).max(180),
            sessionId: z.string().nullable(),
          }),
          outputSchema: z.array(z.object({ number: z.number(), text: z.string() })),
          async execute({ question, sessionId }, { signal }) {
            const rows = await retriever.retrieve(
              question,
              signal,
              sessionId ? { kind: 'session', eventId: 'gd-2026-cn006', sessionId } : undefined,
            );
            if (!rows.length) return [];
            const ranked = await ranker.rank(
              question,
              rows.map((r) => r.text),
              signal,
            );
            return ranked.slice(0, 3).map(({ index }) => {
              const { id, documentId, version, excerpt, title, url } = rows[index];
              const number = sources.push({ id, documentId, version, excerpt, title, url });
              return { number, text: excerpt.slice(0, 520) };
            });
          },
        }),
      ];
      const allowedTools = tools.map((t) => t.name);
      const runtime = createAgentRuntime(
        {
          name: 'supervisor',
          promptVersion: 'bench-single-1',
          allowedTools,
          resultSchema: z.strictObject({
            answer: z.string().min(1).max(3000),
            citations: z.array(z.int().positive()).max(6),
          }),
          limits: { maxRounds: 4, maxToolCalls: 3, timeoutMs: 15000 },
        },
        {
          ...opts.runtime,
          signal: opts.signal,
          deadlineAt: opts.responseDeadlineAt ?? Date.now() + 15000,
          allowedTools,
        },
        tools,
      );
      const decision = await runtime.run(
        model,
        '你是拍卖客服。单独完成问题，只能依据工具结果。每轮只请求一个工具，格式严格为 {"type":"call_tool","name":"search_sessions","input":{"city":null,"category":null,"q":null}} 或 {"type":"call_tool","name":"search_rules","input":{"question":"问题","sessionId":null}}。北京2026秋拍专场用 search_sessions，书画 category 填 painting，q 仅填具体专场关键词，不明确的筛选项填 null。规则用 search_rules，通用问题 sessionId 为空，专场问题须先从工具定位唯一 ID。证据不足或有歧义时说明无法确认，不得给出金额、擅选或编造依据。根据 history 已有结果决定下一步，不重复调用同一工具。查询完成用 finish 返回所有相关专场完整名称、条款要求与引用规则的 number 数组 citations。',
        input.input,
      );
      if (decision.type !== 'finish') return { answer: '信息不足，请补充具体条件。', sources: [] };
      const { answer, citations } = decision.result;
      return {
        answer,
        sources: [...new Set(citations)].map((n) => sources[n - 1]).filter(Boolean),
      };
    },
    async close() {},
  };
}
