import { expect, it, vi } from 'vitest';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import { answerAuctions } from './auctions.js';

it.each([null, '2026-12-04'])('keeps the porcelain subject when endedBy is %s', async (endedBy) => {
  const listSessions = vi.fn<AuctionRepository['listSessions']>(async () => ({
    data: [],
    total: 0,
    isDemo: false,
  }));
  const recommendations = vi.fn<AuctionRepository['recommendations']>(async () => ({
    data: [],
    isDemo: false,
  }));
  await answerAuctions(
    {
      taskId: 'auction',
      type: 'auction',
      question: '瓷器专场',
      dependsOn: [],
      arguments: {
        q: null,
        city: null,
        category: null,
        subject: '瓷器',
        dateFrom: null,
        dateTo: null,
        status: null,
        endedBy,
        recommend: true,
      },
    },
    {
      listSessions,
      recommendations,
      listEvents: vi.fn(),
      eventDetail: vi.fn(),
      sessionDetail: vi.fn(),
      close: vi.fn(),
    },
    new AbortController().signal,
    1000,
  );
  expect(listSessions.mock.calls.map(([query]) => query)).toEqual(
    endedBy ? [{ subject: '瓷器', endedBy, page: 1, pageSize: 5, sort: 'startAsc' }] : [],
  );
  expect(recommendations.mock.calls.map(([query]) => query)).toEqual(
    endedBy ? [] : [{ subject: '瓷器', limit: 5 }],
  );
});

it.each([
  ['2026年11月28日北京有哪些已结束的中国书画专场？请列出开拍时间。', null],
  ['当天结束的书画专场中，查名称含中国书画的场次', '中国书画'],
  ['找中国当代书画', '中国当代书画'],
])('preserves the independently requested catalogue filters: %s', async (question, q) => {
  const listSessions = vi.fn<AuctionRepository['listSessions']>(async () => ({
    data: [],
    total: 0,
    isDemo: false,
  }));
  const repo: AuctionRepository = {
    listSessions,
    listEvents: vi.fn(),
    sessionDetail: vi.fn(),
    eventDetail: vi.fn(),
    recommendations: vi.fn(),
    close: vi.fn(),
  };
  await answerAuctions(
    {
      taskId: 'auction',
      type: 'auction',
      question,
      dependsOn: [],
      arguments: {
        category: 'painting',
        city: '北京',
        dateFrom: '2026-11-28',
        dateTo: '2026-11-28',
        status: 'ended',
        q,
        recommend: false,
      },
    },
    repo,
    new AbortController().signal,
    1000,
  );
  expect(listSessions).toHaveBeenCalledOnce();
  expect(listSessions.mock.calls[0]?.[0]).toEqual({
    category: 'painting',
    city: '北京',
    dateFrom: '2026-11-28',
    dateTo: '2026-11-28',
    status: 'ended',
    page: 1,
    pageSize: 5,
    sort: 'startDesc',
    ...(q && { q }),
  });
});
