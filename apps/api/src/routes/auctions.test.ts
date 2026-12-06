import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerAuctionRoutes } from './auctions.js';

it.each([true, false])(
  'keeps catalogue provenance on empty search and recommendation results (isDemo=%s)',
  async (isDemo) => {
    const app = Fastify();
    const now = new Date('2026-12-06T00:00:00Z');
    const emptyPage = async () => ({ data: [], total: 0, isDemo });
    registerAuctionRoutes(
      app,
      {
        listEvents: emptyPage,
        listSessions: emptyPage,
        recommendations: async () => ({ data: [], isDemo }),
        eventDetail: async () => null,
        sessionDetail: async () => null,
        close: async () => {},
      },
      () => now,
    );
    try {
      for (const endpoint of [
        'auction-events?page=99',
        'auction-sessions?city=广州',
        'auction-recommendations?city=广州',
      ]) {
        const response = await app.inject({ url: '/api/' + endpoint });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          data: [],
          meta: { isDemo, asOf: now.toISOString() },
        });
      }
    } finally {
      await app.close();
    }
  },
);
