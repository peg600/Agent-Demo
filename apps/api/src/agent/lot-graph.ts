import { defineTool } from '@gard/agent-runtime';
import {
  auctionEventSchema,
  auctionEventsQuerySchema,
  auctionIdSchema,
  auctionSessionSchema,
  auctionSessionsQuerySchema,
  lotPassageSchema,
  lotQuerySchema,
  lotRefSchema,
  type LotQuery,
  type LotReference,
} from '@gard/contracts';
import { z } from 'zod';
import type { EngineDependencies } from './engine.js';
import { AgentError, bounded, checkAbort } from './errors.js';
import type { AgentTask } from './planner.js';
import type { AgentAnswer, RuntimeOptions, TaskDependencyResult } from './ports.js';
import { onlineRuntime } from './online-runtime.js';
import {
  domainAnswerSchema,
  eventListSchema,
  sessionListSchema,
  sessionOutcome,
  sessionRefSchema,
  taskAnswerSchema,
  type SessionRef,
} from './protocol.js';
import { lotRequestSchema, lotSummarySchema, type LotSummary } from './lot-schemas.js';

const detailSchema = lotSummarySchema.safeExtend({ passages: z.array(lotPassageSchema).max(256) });
const querySchema = z.strictObject({
  query: lotQuerySchema,
  sessions: z.array(auctionIdSchema).max(50).optional(),
});
const pageSchema = z.array(lotSummarySchema).max(6);
const ids = (lot: LotSummary): LotReference => ({
  lotId: lot.lotId,
  recordVersion: lot.recordVersion,
});
const label = (lot: LotSummary) =>
  `图录号 ${lot.itemCode} · ${lot.artistName}《${lot.title}》` +
  (lot.creationYear ? `（${lot.creationYear}年）` : '');
const changed = () =>
  new AgentError('CATALOGUE_CHANGED', '拍品或所属拍场已变更，请重新查询。', true);
const passageLabels = {
  description: '图录说明',
  inscription: '题识',
  seal: '钤印',
  dedicatee: '上款',
  provenance: '来源',
  depiction: '画面',
  negation: '原文限定',
  age: '年龄记载',
} as const;

function evidence(doc: z.infer<typeof detailSchema>, question: string) {
  const lines: string[] = [];
  const preferred = /几条|几尾|几只|多少条|数量|画了什么/u.test(question)
    ? 'depiction'
    : /来源|征集|来自|家属/u.test(question)
      ? 'provenance'
      : /上款|赠给|题赠/u.test(question)
        ? 'dedicatee'
        : undefined;
  const priority = (p: (typeof doc.passages)[number]) => (p.kind === preferred ? 0 : 1);
  let left = 9500;
  for (const p of [...doc.passages].sort((a, b) => priority(a) - priority(b))) {
    const line = passageLabels[p.kind] + ' · ' + p.quote;
    if (line.length > left) {
      lines.push('其余内容请查阅原始图录。');
      break;
    }
    lines.push(line);
    left -= line.length + 1;
  }
  if (!doc.passages.length) lines.push('当前收录了目录信息，暂无可核对的图录正文。');
  if (/价格|估价|成交|落槌|多少钱|卖了多少/u.test(question))
    lines.push('当前收录的目录没有可核对的价格，请以官网记录为准。');
  return lines;
}

type Services = Pick<EngineDependencies, 'auctions' | 'lots' | 'toolTimeout'>;

// Keep every catalogue operation within the same read-only runtime budget.
// Scope lookup + search + reference expansion + session verification <= five tools.
export async function executeLot(
  deps: Services,
  task: AgentTask,
  dependencies: TaskDependencyResult[],
  options: RuntimeOptions,
): Promise<AgentAnswer> {
  const { lots, auctions } = deps;
  if (!lots) throw new AgentError('LOT_UNAVAILABLE', '拍品检索尚未启用。', true);
  checkAbort(options.signal);
  const args = task.arguments;
  const request = lotRequestSchema.parse(args.lot);
  const timeout = deps.toolTimeout ?? 15000;
  const now = new Date();
  let matchCount: number | undefined;
  const paging = {
    runtime: options,
    onCount(total: number) {
      matchCount = total;
    },
  };
  const runtime = onlineRuntime(
    'auction',
    options,
    { kind: 'chat', runId: 'local', taskId: task.taskId },
    taskAnswerSchema,
    [
      defineTool({
        name: 'search_events',
        roles: ['auction'],
        inputSchema: auctionEventsQuerySchema,
        outputSchema: z.object({
          data: z.array(auctionEventSchema).max(5),
          total: z.int().nonnegative(),
        }),
        execute: (q, c) => bounded(c.signal, timeout, () => auctions.listEvents(q, now)),
      }),
      defineTool({
        name: 'search_sessions',
        roles: ['auction'],
        inputSchema: auctionSessionsQuerySchema,
        outputSchema: z.object({
          data: z.array(auctionSessionSchema).max(50),
          total: z.int().nonnegative(),
        }),
        execute: (q, c) => bounded(c.signal, timeout, () => auctions.listSessions(q, now)),
      }),
      defineTool({
        name: 'search_lots',
        roles: ['auction'],
        inputSchema: querySchema,
        outputSchema: pageSchema,
        execute: ({ query, sessions }, c) =>
          bounded(c.signal, timeout, (s) => lots.search(query, s, sessions, paging)),
      }),
      defineTool({
        name: 'get_lot_detail',
        roles: ['auction'],
        inputSchema: lotRefSchema,
        outputSchema: detailSchema.nullable(),
        execute: (ref, c) => bounded(c.signal, timeout, (s) => lots.detail(ref, s)),
      }),
      defineTool({
        name: 'find_similar_lots',
        roles: ['auction'],
        inputSchema: querySchema.extend({ ref: lotRefSchema }),
        outputSchema: pageSchema,
        execute: ({ ref, query, sessions }, c) =>
          bounded(c.signal, timeout, (s) => lots.similar(ref, query, s, sessions, paging)),
      }),
      defineTool({
        name: 'get_session_detail',
        roles: ['auction'],
        inputSchema: z.array(lotSummarySchema).min(1).max(5),
        outputSchema: z.array(sessionRefSchema).max(5),
        execute: (rows, c) =>
          bounded(c.signal, timeout, async () => {
            const unique = [...new Map(rows.map((l) => [l.sessionId, l])).values()];
            return Promise.all(
              unique.map(async ({ eventId, sessionId }) => {
                const detail = await auctions.sessionDetail(sessionId, now);
                if (
                  !detail ||
                  detail.data.id !== sessionId ||
                  detail.data.eventId !== eventId ||
                  detail.event.id !== eventId ||
                  detail.data.isDemo ||
                  detail.event.isDemo
                )
                  throw changed();
                return {
                  sessionId,
                  eventId,
                  title: detail.data.title,
                  sourceUrl: detail.data.sourceUrl,
                };
              }),
            );
          }),
      }),
    ] as const,
  );
  function result(answer: string, data: z.infer<typeof sessionListSchema>) {
    return domainAnswerSchema.parse({
      schemaVersion: 2,
      taskId: task.taskId,
      outcome: sessionOutcome(data),
      data,
      answer,
      sources: [],
    });
  }
  function none(answer = '在已收录的拍品中没有找到符合条件的记录，请核对作品名、作者或图录号。') {
    return result(answer, { kind: 'session_list', mode: 'list', sessions: [], lots: [], total: 0 });
  }
  let sessionIds: string[] | undefined;
  let eventId = task.selectedEvent;
  for (const dep of dependencies) {
    if (
      !('data' in dep) ||
      dep.data.kind !== 'session_list' ||
      dep.data.ambiguous ||
      !dep.data.sessions.length ||
      (dep.data.total !== null &&
        dep.data.total > (dep.data.lots?.length ?? dep.data.sessions.length))
    )
      return none('请先明确要查找拍品的拍场。');
    const ids = dep.data.sessions.map((s) => s.sessionId);
    sessionIds = sessionIds ? sessionIds.filter((id) => ids.includes(id)) : ids;
  }
  if (args.eventQuery) {
    const page = await runtime.call('search_events', {
      page: 1,
      pageSize: 5,
      q: args.eventQuery,
      ...(args.city && { city: args.city }),
    });
    if (eventId && !page.data.some((event) => event.id === eventId)) throw changed();
    if (!page.total) return none('没有查到指定拍卖会，请核对拍卖会名称。');
    if (!eventId && page.total > 1) {
      const data = eventListSchema.parse({
        kind: 'event_list',
        total: page.total,
        ambiguous: true,
        events: page.data.map(({ id, title, city, startsAt, endsAt, sessionCount, sourceUrl }) => ({
          eventId: id,
          title,
          city,
          startsAt,
          endsAt,
          sessionCount,
          sourceUrl,
        })),
      });
      return domainAnswerSchema.parse({
        schemaVersion: 2,
        taskId: task.taskId,
        outcome: 'need_clarification',
        data,
        sources: [],
        answer: '有多个拍卖会符合条件，请选择要查询的拍卖会。',
      });
    }
    eventId ??= page.data[0]?.id;
    if (!eventId) throw changed();
  }
  const filters = Object.fromEntries(
    ['q', 'city', 'category', 'subject', 'status', 'dateFrom', 'dateTo', 'endedBy'].flatMap(
      (key) => {
        const value = args[key as keyof typeof args];
        return value ? [[key, value]] : [];
      },
    ),
  );
  if (Object.keys(filters).length || task.selectedSession) {
    const page = await runtime.call('search_sessions', {
      page: 1,
      pageSize: 50,
      sort: 'startAsc',
      ...filters,
      ...(eventId && { eventId }),
    });
    if (eventId && page.data.some((s) => s.eventId !== eventId)) throw changed();
    const possible = page.data.filter((s) => !sessionIds || sessionIds.includes(s.id));
    if (task.selectedSession) {
      if (!possible.some((s) => s.id === task.selectedSession)) throw changed();
      sessionIds = [task.selectedSession];
    } else if ((args.q && possible.length > 1) || page.total > page.data.length) {
      if (!possible.length) return none('请缩小拍场范围，再查找拍品。');
      const sessions = possible.slice(0, 5).map((s) => ({
        sessionId: s.id,
        eventId: s.eventId,
        title: s.title,
        sourceUrl: s.sourceUrl,
      }));
      return result('有多个拍场符合条件，请选择查询范围。', {
        kind: 'session_list',
        mode: 'list',
        sessions,
        ambiguous: true,
        total: page.total,
      });
    } else sessionIds = possible.map((s) => s.id);
  }
  if (sessionIds && !sessionIds.length) return none('没有查到相符的拍场，请核对查询条件。');
  const choose = request.mode === 'detail' || request.mode === 'similar';
  if (choose && !request.title && !request.itemCode && !task.selectedLot)
    return none('请提供要查询的作品名或图录号。');
  if (choose && request.semanticText) return none('请用作品名或图录号定位具体拍品。');
  const limit = request.limit ?? 5;
  const page = args.page ?? 1;
  const offset = (page - 1) * limit;
  if (request.mode === 'detail' && page > 1)
    return none('请先通过列表翻页确认具体拍品，再查询详情。');
  const semanticText = request.semanticText?.trim();
  const expanded =
    semanticText && /游鱼|鱼藻|水族/u.test(semanticText)
      ? [...new Set([semanticText, '游鱼', '鱼藻', '水族'])].join(' ').slice(0, 500)
      : semanticText;
  const query: LotQuery = lotQuerySchema.parse({
    ...(eventId && { eventId }),
    ...(request.artistName && { artistName: request.artistName }),
    ...(request.title && { title: request.title.replace(/^《(.+)》$/u, '$1') }),
    ...(request.itemCode && { itemCode: request.itemCode }),
    ...(request.creationYear && { creationYear: request.creationYear }),
    ...(request.text && { text: request.text }),
    ...(expanded && { semanticText: expanded }),
    ...(!choose && { offset }),
    ...(request.mode !== 'similar' &&
      request.excludeItemCodes?.length && { excludeItemCodes: request.excludeItemCodes }),
    limit: choose ? 6 : limit + 1,
  });
  const scope = sessionIds ? { sessions: sessionIds } : {};
  let detail: z.infer<typeof detailSchema> | undefined;
  let matches: LotSummary[];
  let seedLot: LotReference | undefined;
  let mode: 'list' | 'recommend' | 'detail' = request.mode === 'recommend' ? 'recommend' : 'list';
  if (task.selectedLot) {
    if (!choose) throw changed();
    const ref = task.selectedLot;
    const selected = await runtime.call('get_lot_detail', ref);
    if (
      !selected ||
      selected.lotId !== ref.lotId ||
      selected.recordVersion !== ref.recordVersion ||
      (sessionIds && !sessionIds.includes(selected.sessionId)) ||
      (eventId && selected.eventId !== eventId) ||
      (query.artistName && selected.artistName !== query.artistName) ||
      (query.itemCode && selected.itemCode !== query.itemCode) ||
      (query.title && selected.title !== query.title) ||
      (query.creationYear && selected.creationYear !== query.creationYear) ||
      query.excludeItemCodes?.includes(selected.itemCode) ||
      (query.text &&
        ![selected.title, ...selected.passages.map((p) => p.quote)].some((line) =>
          line.includes(query.text!),
        ))
    )
      throw changed();
    const { passages, ...summary } = selected;
    matches = [summary];
    if (request.mode === 'detail') detail = { ...summary, passages };
  } else {
    matches = await runtime.call('search_lots', { query, ...scope });
  }
  if (choose && matches.length > 1) {
    const candidates = matches.slice(0, 5);
    return result(['找到多件匹配拍品，请选择要查询的一件。', ...candidates.map(label)].join('\n'), {
      kind: 'session_list',
      mode: 'list',
      sessions: [],
      lots: candidates,
      ambiguous: true,
      total: matchCount ?? matches.length,
    });
  }
  if (!matches.length)
    return !choose && page > 1 ? none(`第 ${page} 页没有结果，请核对页码和筛选条件。`) : none();
  if (choose) {
    const lot = matches[0]!;
    const ref = ids(lot);
    if (request.mode === 'similar') {
      seedLot = ref;
      // An artist attached to the reference title disambiguates that work.
      // Require a separate constraint for the *results*, including "same artist".
      const sameArtist = /同一?(?:作者|画家)|同为.{1,15}(?:所作|作品)|(?:他|她)的其他/u.test(
        task.question,
      );
      const targetArtist = request.similarArtistName ?? (sameArtist ? lot.artistName : undefined);
      matchCount = undefined;
      matches = await runtime.call('find_similar_lots', {
        ref,
        query: {
          limit: limit + 1,
          offset,
          ...(eventId && { eventId }),
          ...(targetArtist && { artistName: targetArtist }),
          ...(request.creationYear && { creationYear: request.creationYear }),
          ...(request.text && { text: request.text }),
          ...(request.similarityText && { similarityText: request.similarityText }),
          ...(request.excludeItemCodes?.length && { excludeItemCodes: request.excludeItemCodes }),
        },
        ...scope,
      });
      if (!matches.length) return none('当前没有找到其他相似拍品。');
      mode = 'recommend';
    } else {
      const doc = detail ?? (await runtime.call('get_lot_detail', ref));
      if (
        !doc ||
        doc.recordVersion !== ref.recordVersion ||
        doc.lotId !== ref.lotId ||
        doc.sessionId !== lot.sessionId ||
        doc.eventId !== lot.eventId
      )
        throw changed();
      detail = doc;
      mode = 'detail';
    }
  }
  const rows = matches.slice(0, limit);
  const sessions: SessionRef[] = await runtime.call('get_session_detail', rows);
  const total =
    mode === 'recommend' ? null : mode === 'detail' ? 1 : (matchCount ?? offset + matches.length);
  const pageSummary =
    matchCount === undefined
      ? ''
      : `共 ${matchCount} 件，第 ${page}/${Math.ceil(matchCount / limit)} 页，列出第 ${offset + 1} 至 ${offset + rows.length} 件。`;
  const header = detail
    ? '中国嘉德拍品详情'
    : seedLot
      ? '按作品文本相似度推荐'
      : mode === 'recommend'
        ? '已收录的推荐拍品'
        : '已收录的匹配拍品';
  const answer = [
    header,
    ...(!detail && pageSummary ? [pageSummary] : []),
    ...rows.map((lot) => {
      const session = sessions.find(
        (s) => s.sessionId === lot.sessionId && s.eventId === lot.eventId,
      );
      if (!session) throw changed();
      return [
        label(lot),
        session.title + ' · /sessions/' + session.sessionId,
        ...(detail ? evidence(detail, task.question) : []),
        lot.sourceUrl,
      ].join('\n');
    }),
    ...(matches.length > rows.length
      ? [`还有其他匹配结果，可继续查询第 ${page + 1} 页，或按作者、拍场、图录号缩小范围。`]
      : []),
  ].join('\n\n');
  return result(answer, {
    kind: 'session_list',
    mode,
    total,
    sessions,
    lots: rows,
    ...(seedLot && { seedLot }),
  });
}
