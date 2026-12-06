import { describe, expect, it } from 'vitest';
import { createDemoCatalogue } from './catalog.js';

describe('demo catalogue schedule', () => {
  it('keeps dates and IDs stable across repeated runs on the same Shanghai day', () => {
    const morning = createDemoCatalogue(new Date('2027-12-30T16:00:00.000Z'));
    const evening = createDemoCatalogue(new Date('2027-12-31T15:59:59.999Z'));
    const tomorrow = createDemoCatalogue(new Date('2027-12-31T16:00:00.000Z'));
    expect(evening).toEqual(morning);
    expect(tomorrow.events.map(({ id }) => id)).toEqual(morning.events.map(({ id }) => id));
    expect(tomorrow.sessions.map(({ id }) => id)).toEqual(morning.sessions.map(({ id }) => id));
    expect(tomorrow.sessions.find(({ id }) => id === 'demo-session-autumn-ink')?.startsAt).toBe(
      '2028-01-02T02:00:00.000Z',
    );
  });

  it('provides ongoing, upcoming, and ended samples across a calendar year boundary', () => {
    const now = new Date('2027-12-31T15:59:59.999Z');
    const { events, sessions } = createDemoCatalogue(now);
    expect(events).toHaveLength(3);
    expect(sessions).toHaveLength(12);
    expect(sessions.find(({ id }) => id === 'demo-session-autumn-jade')).toMatchObject({
      startsAt: '2027-12-30T16:00:00.000Z',
      endsAt: '2027-12-31T16:00:00.000Z',
      isDemo: true,
    });
    expect(sessions.find(({ id }) => id === 'demo-session-autumn-ink')?.startsAt).toBe(
      '2028-01-01T02:00:00.000Z',
    );
    expect(events.find(({ city }) => city === '上海')?.startsAt).toBe('2028-01-07T01:00:00.000Z');
    const historical = sessions.filter(({ eventId }) => eventId === 'demo-event-summer-2026');
    expect(historical).toHaveLength(2);
    expect(historical.every(({ endsAt }) => Date.parse(endsAt) < now.getTime())).toBe(true);
  });

  it('keeps related sessions and previews within the shifted event schedule', () => {
    const { events, sessions } = createDemoCatalogue(new Date('2032-02-29T00:00:00.000Z'));
    for (const event of events) {
      expect(event.isDemo).toBe(true);
      expect(Date.parse(event.previewStartsAt)).toBeLessThan(Date.parse(event.previewEndsAt));
      expect(Date.parse(event.previewEndsAt)).toBeLessThan(Date.parse(event.startsAt));
      for (const session of sessions.filter(({ eventId }) => eventId === event.id)) {
        expect(session.isDemo).toBe(true);
        expect(Date.parse(session.startsAt)).toBeGreaterThanOrEqual(Date.parse(event.startsAt));
        expect(Date.parse(session.endsAt)).toBeLessThanOrEqual(Date.parse(event.endsAt));
      }
    }
  });
});
