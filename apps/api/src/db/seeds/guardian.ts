import { auctionEventRecordSchema, auctionSessionRecordSchema } from '@gard/contracts';
import records from './guardian-autumn-2026.json' with { type: 'json' };

export function guardianAutumnCatalogue() {
  const eventId = 'gd-2026-cn006';
  const title = '中国嘉德2026年秋季拍卖会';
  const source = {
    isDemo: false,
    sourceUrl: 'https://www.cguardian.com/auctions/auction-result',
    sourceNote:
      '中国嘉德官网拍卖结果，2026-12-06 核对。时间为北京时间。类别及细分题材为本站筛选标签。',
  };
  const sessions = records.map(({ stage, ...row }) =>
    auctionSessionRecordSchema.parse({
      ...row,
      ...source,
      eventId,
      lotCount: null,
      description: `${title}（${stage}）。官网已公布本专场拍卖结果。`,
    }),
  );
  const event = auctionEventRecordSchema.parse({
    ...source,
    id: eventId,
    title,
    city: '北京',
    venue: '嘉德艺术中心',
    address: '北京市东城区王府井大街1号',
    // Include online bidding windows as well as the on-site sessions.
    startsAt: new Date(Math.min(...sessions.map((row) => Date.parse(row.startsAt)))).toISOString(),
    endsAt: new Date(Math.max(...sessions.map((row) => Date.parse(row.endsAt)))).toISOString(),
    previewStartsAt: null,
    previewEndsAt: null,
    description: '两阶段合计44个专场。档期覆盖已收录专场从最早开始到最晚结束的时间。',
  });
  return { event, sessions };
}
