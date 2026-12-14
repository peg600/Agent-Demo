import { auctionRecommendationsQuerySchema, auctionSessionsQuerySchema } from '@gard/contracts';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import type { AgentTask } from '../agent/planner.js';
import { bounded } from '../agent/errors.js';
import { recordOperation } from '../adapters/tracing.js';
import type { AgentAnswer } from '../agent/ports.js';
import { domainAnswerSchema, sessionListSchema, sessionOutcome } from '../agent/protocol.js';

export async function answerAuctions(
  task: AgentTask,
  repository: AuctionRepository,
  signal: AbortSignal,
  timeout: number,
  eventId?: string,
): Promise<AgentAnswer> {
  const startedAt = Date.now();
  const args = task.arguments;
  const q = args.q?.trim() || null;
  const now = new Date();
  const page = args.page ?? 1;
  const { data, total } = await bounded(signal, timeout, async () => {
    if (
      !eventId &&
      args.recommend &&
      args.page == null &&
      !args.dateFrom &&
      !args.dateTo &&
      !args.endedBy &&
      !args.status &&
      !q
    ) {
      const filters = auctionRecommendationsQuerySchema.parse({
        ...(args.city ? { city: args.city } : {}),
        ...(args.category ? { category: args.category } : {}),
        ...(args.subject ? { subject: args.subject } : {}),
        limit: 5,
      });
      return {
        data: (await repository.recommendations(filters, now)).data.map((result) => result.session),
        total: null,
      };
    }
    const filters = auctionSessionsQuerySchema.parse({
      page,
      pageSize: 5,
      ...(eventId && { eventId }),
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
    return repository.listSessions(filters, now);
  });
  if (eventId && data.some((s) => s.eventId !== eventId))
    throw new Error('Catalogue returned a session outside the selected event');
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
  const result = {
    answer: data.length
      ? `${data[0]?.isDemo ? '本地虚构演示拍场' : '中国嘉德官网收录拍场'}（北京时间）：\n${data.map((s) => `• ${s.title}｜${s.city}｜${date(s.startsAt)} 至 ${date(s.endsAt)}｜${s.status === 'ongoing' ? '进行中' : s.status === 'upcoming' ? '即将开始' : '已结束，可预约拍后咨询'}\n  目录：/sessions/${s.id}`).join('\n')}`
      : '目录中没有符合条件的拍场。请调整类别、城市或日期。',
    sources: [],
  };
  if (!task.schemaVersion) return result;
  const list = sessionListSchema.parse({
    kind: 'session_list',
    mode: total === null ? 'recommend' : 'list',
    ...(args.intent === 'session_detail' &&
      data.length &&
      total !== null &&
      total > 1 && { ambiguous: true }),
    total: total === null || data.length ? total : 0,
    sessions: data.map((s) => ({
      eventId: s.eventId,
      sessionId: s.id,
      title: s.title,
      sourceUrl: s.sourceUrl,
    })),
  });
  if (total !== null && (total > data.length || args.page)) {
    const first = (page - 1) * 5 + 1;
    const last = first + data.length - 1;
    if (!data.length && total)
      result.answer = `共 ${total} 个匹配专场，第 ${page} 页没有结果。请指定第 1 至 ${Math.ceil(total / 5)} 页。`;
    else if (data.length)
      result.answer +=
        `\n共 ${total} 个匹配专场，第 ${page}/${Math.ceil(total / 5)} 页，列出第 ${first} 至 ${last} 个。` +
        (last < total ? `可继续查询第 ${page + 1} 页。` : '');
  }
  if (list.ambiguous) result.answer += '\n有多个专场符合条件，请提供完整专场名称或开拍日期。';
  return domainAnswerSchema.parse({
    ...result,
    schemaVersion: 2,
    taskId: task.taskId,
    outcome: sessionOutcome(list),
    data: list,
  });
}
