import { auctionRecommendationsQuerySchema, auctionSessionsQuerySchema } from '@gard/contracts';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import type { AgentTask } from '../agent/planner.js';
import { bounded } from '../agent/errors.js';
import { recordOperation } from '../adapters/tracing.js';
import type { AgentAnswer } from '../agent/ports.js';

export async function answerAuctions(
  task: AgentTask,
  repository: AuctionRepository,
  signal: AbortSignal,
  timeout: number,
): Promise<AgentAnswer> {
  const startedAt = Date.now();
  const args = task.arguments;
  const q = args.q?.trim() || null;
  const now = new Date();
  const data = await bounded(signal, timeout, async () => {
    if (args.recommend && !args.dateFrom && !args.dateTo && !args.endedBy && !args.status && !q) {
      const filters = auctionRecommendationsQuerySchema.parse({
        ...(args.city ? { city: args.city } : {}),
        ...(args.category ? { category: args.category } : {}),
        ...(args.subject ? { subject: args.subject } : {}),
        limit: 5,
      });
      return (await repository.recommendations(filters, now)).data.map((result) => result.session);
    }
    const filters = auctionSessionsQuerySchema.parse({
      page: 1,
      pageSize: 5,
      sort: args.status === 'ended' ? 'startDesc' : 'startAsc',
      ...Object.fromEntries(
        Object.entries({
          q,
          city: args.city,
          category: args.category,
          subject: args.subject,
          status: args.status,
          dateFrom: args.dateFrom,
          dateTo: args.dateTo,
          endedBy: args.endedBy,
        }).filter(([, value]) => value != null),
      ),
    });
    return (await repository.listSessions(filters, now)).data;
  });
  const date = (value: string) =>
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      dateStyle: 'short',
      timeStyle: 'short',
      hour12: false,
    }).format(new Date(value));
  await recordOperation('tool', 'tool.auction', startedAt, {
    metadata: { sessions: data.length },
  });
  return {
    answer: data.length
      ? `${data[0]?.isDemo ? '本地虚构演示拍场' : '中国嘉德官网收录拍场'}（北京时间）：\n${data.map((s) => `• ${s.title}｜${s.city}｜${date(s.startsAt)} 至 ${date(s.endsAt)}｜${s.status === 'ongoing' ? '进行中' : s.status === 'upcoming' ? '即将开始' : '已结束，可预约拍后咨询'}\n  目录：/sessions/${s.id}`).join('\n')}`
      : '目录中没有符合条件的拍场。请调整类别、城市或日期。',
    sources: [],
  };
}
