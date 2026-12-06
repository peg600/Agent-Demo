import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { guardianAutumnCatalogue } from './guardian.js';

describe('the Guardian 2026 autumn import', () => {
  it('tags individual sessions independently of series titles and broad catalogue categories', () => {
    const { sessions } = guardianAutumnCatalogue();
    const ids = (subject: (typeof sessions)[number]['subjects'][number]) =>
      sessions.filter((session) => session.subjects.includes(subject)).map((s) => s.id.slice(-3));
    expect(ids('瓷器')).toEqual(['010', '018']);
    expect(ids('紫砂')).toEqual(['011']);
    expect(ids('玉器')).toEqual(['012']);
    expect(ids('茶')).toEqual(['034']);
    expect(ids('茶具')).toEqual(['013', '014']);
    expect(ids('碑帖')).toEqual(['039']);
    expect(sessions.find((session) => session.id.endsWith('-017'))?.subjects).toEqual([]);
  });

  it('retains stable official identities and the published time window of every session', () => {
    const { event, sessions } = guardianAutumnCatalogue();
    const source = JSON.parse(
      readFileSync(
        new URL('../../../../../knowledge/guardian-2026-12-06.json', import.meta.url),
        'utf8',
      ),
    ) as { documents: { kind: string; chunks: string[] }[] };
    const schedules = source.documents
      .filter((d) => d.kind === 'schedule')
      .flatMap((d) => d.chunks);
    expect(new Set(sessions.map((s) => s.id)).size).toBe(44);
    expect(sessions).toHaveLength(44);
    for (const session of sessions) {
      expect(session.id).toMatch(/^gd-2026-cn006-008-\d{3}$/);
      expect(session.eventId).toBe(event.id);
      expect(session.isDemo).toBe(false);
      expect(session.lotCount).toBeNull();
      const matches = schedules.filter((s) => s.includes(`｜${session.title}。官网拍卖结果`));
      expect(matches).toHaveLength(1);
      for (const time of [session.startsAt, session.endsAt]) {
        expect(time).toMatch(/\+08:00$/);
        expect(matches[0]).toContain(time.slice(0, 16).replace('T', ' '));
      }
      if (session.hall) expect(matches[0]).toContain(session.hall);
      expect(Date.parse(session.startsAt)).toBeLessThan(Date.parse(session.endsAt));
    }
    expect(sessions.filter((s) => s.hall === null)).toHaveLength(7);
    expect(Date.parse(event.startsAt)).toBe(
      Math.min(...sessions.map((s) => Date.parse(s.startsAt))),
    );
    expect(Date.parse(event.endsAt)).toBe(Math.max(...sessions.map((s) => Date.parse(s.endsAt))));
    expect(event.previewStartsAt).toBeNull();
    expect(event.previewEndsAt).toBeNull();
  });
});
