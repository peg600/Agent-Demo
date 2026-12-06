import { type AuctionEventRecord, type AuctionSessionRecord } from '@gard/contracts';

// Hand-authored fixtures use fixed dates to describe the offsets within each event.
// See knowledge/auction-sources.md for the separately recorded public references.
const provenance = {
  isDemo: true as const,
  sourceUrl: 'https://www.cguardian.com/auctions/auction-preview',
  sourceNote:
    '演示数据：参考中国嘉德公开拍卖分类；本记录的名称、日期、地点、拍品数均为本地虚构，不代表官网安排。',
};

const eventTemplates: (AuctionEventRecord & {
  startDayOffset: number;
  previewStartsAt: string;
  previewEndsAt: string;
})[] = [
  {
    id: 'demo-event-autumn-2026',
    startDayOffset: -1,
    title: '嘉德秋季雅集 · 演示拍卖会',
    city: '北京',
    venue: '演示艺术中心',
    address: '北京市东城区演示路 1 号（虚构地址）',
    startsAt: '2026-11-26T09:00:00+08:00',
    endsAt: '2026-11-29T20:00:00+08:00',
    previewStartsAt: '2026-11-24T10:00:00+08:00',
    previewEndsAt: '2026-11-25T18:00:00+08:00',
    description:
      '以中国书画、瓷器、珠宝与佳酿为主题的本地演示拍卖会，用于体验跨拍场查询和时间筛选。此处不接受竞价或报名。',
    ...provenance,
  },
  {
    id: 'demo-event-winter-2026',
    startDayOffset: 7,
    title: '嘉德冬日艺选 · 演示拍卖会',
    city: '上海',
    venue: '演示收藏空间',
    address: '上海市黄浦区演示路 8 号（虚构地址）',
    startsAt: '2026-12-05T09:00:00+08:00',
    endsAt: '2026-12-06T19:00:00+08:00',
    previewStartsAt: '2026-12-03T10:00:00+08:00',
    previewEndsAt: '2026-12-04T18:00:00+08:00',
    description:
      '面向不同收藏兴趣的模拟冬日拍卖会，覆盖当代艺术、古籍、珠宝和瓷器，供预约前的信息查询功能开发使用。',
    ...provenance,
  },
  {
    id: 'demo-event-summer-2026',
    startDayOffset: -90,
    title: '嘉德夏日藏趣 · 演示历史拍卖会',
    city: '北京',
    venue: '演示艺术中心',
    address: '北京市东城区演示路 1 号（虚构地址）',
    startsAt: '2026-08-15T09:00:00+08:00',
    endsAt: '2026-08-16T18:00:00+08:00',
    previewStartsAt: '2026-08-13T10:00:00+08:00',
    previewEndsAt: '2026-08-14T18:00:00+08:00',
    description: '已结束的演示拍卖会，用于检查历史档期展示和推荐排除逻辑，不包含真实成交记录。',
    ...provenance,
  },
];

const sessionTemplates: AuctionSessionRecord[] = [
  {
    id: 'demo-session-autumn-ink',
    subjects: [],
    eventId: 'demo-event-autumn-2026',
    title: '墨韵清赏——中国书画演示专场',
    category: 'painting',
    startsAt: '2026-11-28T10:00:00+08:00',
    endsAt: '2026-11-28T13:00:00+08:00',
    hall: '演示 A 厅',
    lotCount: 86,
    description: '模拟书画专场，供演示拍场推荐和咨询预约。不提供真实拍品与成交价。',
    ...provenance,
  },
  {
    id: 'demo-session-autumn-jade',
    subjects: ['珠宝', '翡翠'],
    eventId: 'demo-event-autumn-2026',
    title: '玉色流光——珠宝翡翠演示专场',
    category: 'jewelry',
    startsAt: '2026-11-27T00:00:00+08:00',
    endsAt: '2026-11-28T00:00:00+08:00',
    hall: '演示 B 厅',
    lotCount: 64,
    description: '整日时间窗仅为覆盖进行中状态的演示数据，不代表正式开拍时长。',
    ...provenance,
  },
  {
    id: 'demo-session-autumn-porcelain',
    subjects: ['瓷器', '工艺品'],
    eventId: 'demo-event-autumn-2026',
    title: '器物新赏——瓷器与工艺品演示专场',
    category: 'porcelain',
    startsAt: '2026-11-27T14:00:00+08:00',
    endsAt: '2026-11-27T17:00:00+08:00',
    hall: '演示 A 厅',
    lotCount: 112,
    description: '按类别与城市查询的瓷器演示专场，数量为人工编写。',
    ...provenance,
  },
  {
    id: 'demo-session-autumn-wine',
    subjects: ['酒', '茶'],
    eventId: 'demo-event-autumn-2026',
    title: '陈香雅酌——佳酿与茶演示专场',
    category: 'wine',
    startsAt: '2026-11-28T10:00:00+08:00',
    endsAt: '2026-11-28T12:30:00+08:00',
    hall: '演示 C 厅',
    lotCount: 78,
    description: '用于演示佳酿与茶分类，不提供任何真品、库存或购买承诺。',
    ...provenance,
  },
  {
    id: 'demo-session-autumn-books',
    subjects: ['古籍'],
    eventId: 'demo-event-autumn-2026',
    title: '纸上春秋——古籍善本演示专场',
    category: 'books',
    startsAt: '2026-11-28T14:00:00+08:00',
    endsAt: '2026-11-28T17:00:00+08:00',
    hall: '演示 B 厅',
    lotCount: 95,
    description: '古籍善本主题，用于展示一场拍卖会中不同拍场的日程与会场。',
    ...provenance,
  },
  {
    id: 'demo-session-autumn-contemporary',
    subjects: ['当代艺术'],
    eventId: 'demo-event-autumn-2026',
    title: '时代色彩——当代艺术演示专场',
    category: 'contemporary',
    startsAt: '2026-11-29T14:00:00+08:00',
    endsAt: '2026-11-29T18:00:00+08:00',
    hall: '演示 A 厅',
    lotCount: 42,
    description: '模拟二十世纪及当代艺术专场，适合检查跨日筛选与临近开拍排序。',
    ...provenance,
  },
  {
    id: 'demo-session-winter-art',
    subjects: ['当代艺术'],
    eventId: 'demo-event-winter-2026',
    title: '冬日观色——当代艺术演示专场',
    category: 'contemporary',
    startsAt: '2026-12-05T10:00:00+08:00',
    endsAt: '2026-12-05T12:00:00+08:00',
    hall: '演示一厅',
    lotCount: 38,
    description: '上海模拟档期，支持城市筛选与未来拍场推荐。',
    ...provenance,
  },
  {
    id: 'demo-session-winter-books',
    subjects: ['古籍'],
    eventId: 'demo-event-winter-2026',
    title: '书林拾珍——古籍演示专场',
    category: 'books',
    startsAt: '2026-12-05T14:00:00+08:00',
    endsAt: '2026-12-05T17:00:00+08:00',
    hall: '演示二厅',
    lotCount: 73,
    description: '用于演示按兴趣类别寻找尚未开始的专场。',
    ...provenance,
  },
  {
    id: 'demo-session-winter-jewel',
    subjects: ['珠宝'],
    eventId: 'demo-event-winter-2026',
    title: '璀璨冬藏——珠宝演示专场',
    category: 'jewelry',
    startsAt: '2026-12-06T10:00:00+08:00',
    endsAt: '2026-12-06T12:00:00+08:00',
    hall: '演示一厅',
    lotCount: 56,
    description: '珠宝分类未来拍场，无真实拍品、价格或报名名额。',
    ...provenance,
  },
  {
    id: 'demo-session-winter-ceramics',
    subjects: ['瓷器'],
    eventId: 'demo-event-winter-2026',
    title: '雅器冬赏——瓷器演示专场',
    category: 'porcelain',
    startsAt: '2026-12-06T14:00:00+08:00',
    endsAt: '2026-12-06T18:00:00+08:00',
    hall: '演示二厅',
    lotCount: 101,
    description: '用于演示拍卖会详情与拍场详情之间的关联导航。',
    ...provenance,
  },
  {
    id: 'demo-session-summer-ink',
    subjects: [],
    eventId: 'demo-event-summer-2026',
    title: '夏山清远——书画演示专场',
    category: 'painting',
    startsAt: '2026-08-15T10:00:00+08:00',
    endsAt: '2026-08-15T14:00:00+08:00',
    hall: '演示 A 厅',
    lotCount: 68,
    description: '已结束的历史演示拍场，应从当前推荐中排除。',
    ...provenance,
  },
  {
    id: 'demo-session-summer-tea',
    subjects: ['茶'],
    eventId: 'demo-event-summer-2026',
    title: '清茗旧藏——佳茗演示专场',
    category: 'wine',
    startsAt: '2026-08-16T10:00:00+08:00',
    endsAt: '2026-08-16T13:00:00+08:00',
    hall: '演示 C 厅',
    lotCount: 52,
    description: '历史类别筛选样本，不代表任何真实成交结果。',
    ...provenance,
  },
];

const millisecondsPerDay = 24 * 60 * 60 * 1000;
const shanghaiDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function createDemoCatalogue(now: Date) {
  const today = Date.parse(`${shanghaiDate.format(now)}T00:00:00+08:00`);
  const eventShifts = new Map<string, number>();
  const shift = (time: string, milliseconds: number) =>
    new Date(Date.parse(time) + milliseconds).toISOString();

  const events = eventTemplates.map(({ startDayOffset, ...event }) => {
    const templateDay = Date.parse(`${event.startsAt.slice(0, 10)}T00:00:00+08:00`);
    const milliseconds = today + startDayOffset * millisecondsPerDay - templateDay;
    eventShifts.set(event.id, milliseconds);
    return {
      ...event,
      startsAt: shift(event.startsAt, milliseconds),
      endsAt: shift(event.endsAt, milliseconds),
      previewStartsAt: shift(event.previewStartsAt, milliseconds),
      previewEndsAt: shift(event.previewEndsAt, milliseconds),
    };
  });
  const sessions = sessionTemplates.map((session) => {
    const milliseconds = eventShifts.get(session.eventId);
    if (milliseconds === undefined) throw new Error(`Unknown demo event: ${session.eventId}`);
    return {
      ...session,
      startsAt: shift(session.startsAt, milliseconds),
      endsAt: shift(session.endsAt, milliseconds),
    };
  });
  return { events, sessions };
}
