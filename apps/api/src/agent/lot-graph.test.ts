import { describe, it, expect, vi } from 'vitest';
import { fixtureAuctions } from '../../evals/lib/fixtures.js';
import { guardianAutumnCatalogue } from '../db/seeds/guardian.js';
import { autumnSample } from '../../../ingestion/src/lots-sample.js';
import type { LotSearch } from '../adapters/lot-search.js';
import { executeLot } from './lot-graph.js';
import type { AgentTask } from './planner.js';
import type { LotRequest } from './lot-schemas.js';

async function fixture() {
  const { event, sessions } = guardianAutumnCatalogue();
  const { rows } = await autumnSample();
  const catalogue = sessions.map((s) => ({
    ...s,
    city: event.city,
    venue: event.venue,
    eventTitle: event.title,
    status: 'ended' as const,
  }));
  const auctions = fixtureAuctions(catalogue);
  const parent = { ...event, sessionCount: catalogue.length, status: 'ended' as const };
  auctions.sessionDetail = async (id) => ({
    data: catalogue.find((s) => s.id === id)!,
    event: parent,
  });
  auctions.listEvents = async () => ({ data: [parent], total: 1, isDemo: false });
  const hits = rows.map(
    ({ eventId, sessionId, itemCode, lotId, artistName, title, sourceUrl, creationYear }, i) => ({
      eventId,
      sessionId,
      itemCode,
      lotId,
      artistName,
      title,
      sourceUrl,
      creationYear,
      recordVersion: String(i + 1).repeat(64),
    }),
  );
  const first = hits[0]!;
  const detail = vi.fn<LotSearch['detail']>(async () => ({
    ...first,
    passages: rows[0]!.passages,
  }));
  const search = vi.fn<LotSearch['search']>(async () => [first]);
  const similar = vi.fn<LotSearch['similar']>(async () => hits.slice(1));
  const lots = { search, detail, similar, locate: vi.fn<LotSearch['locate']>() };
  const reserve = vi.fn(async () => true);
  const ref = { lotId: first.lotId, recordVersion: first.recordVersion };
  const task: AgentTask = {
    type: 'auction',
    schemaVersion: 2,
    taskId: 'A',
    question: '齐白石《有余图》成交价？',
    dependsOn: [],
    arguments: {
      q: null,
      city: null,
      category: null,
      status: null,
      dateFrom: null,
      dateTo: null,
      recommend: false,
    },
  };
  const ask = (
    lot: LotRequest,
    overrides: Partial<AgentTask> = {},
    filters: Partial<AgentTask['arguments']> = {},
  ) =>
    executeLot(
      { lots, auctions },
      { ...task, ...overrides, arguments: { ...task.arguments, ...filters, lot } },
      [],
      {
        signal: new AbortController().signal,
        runtime: { reserve, owner: { kind: 'chat', runId: 'test', taskId: 'A' } },
      },
    );
  return { first, ref, hits, search, detail, ask, similar, reserve, auctions };
}

describe('lot task on the auction runtime', () => {
  const request = { mode: 'detail', title: '有余图', artistName: '齐白石' } as const;
  it('requires verified catalogue ownership, quotes original passages and never invents an amount', async () => {
    const { ask, first, reserve, ref, detail, auctions } = await fixture();
    const found = await ask(request, {}, { eventQuery: '秋拍', category: 'painting' });
    expect(found).toMatchObject({
      outcome: 'answered',
      data: { sessions: [{ sessionId: first.sessionId }], lots: [ref] },
    });
    expect(found.answer).toContain('上款“定国同志”即孙定国');
    expect(found.answer).toContain('不画一笔水');
    expect(found.answer).toContain('没有可核对的价格');
    expect(found.answer).toContain(first.sourceUrl);
    expect(detail.mock.calls[0]?.[0]).toEqual(ref);
    expect(reserve).toHaveBeenCalledTimes(5);
    auctions.sessionDetail = async () => null;
    await expect(ask(request)).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
  });
  it('rejects a result with another item’s source URL', async () => {
    const { ask, hits, first, search } = await fixture();
    search.mockResolvedValueOnce([{ ...first, sourceUrl: hits[1]!.sourceUrl }]);
    await expect(ask(request)).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });
  });
  it('keeps choices separate from sessions and rejects moved or withdrawn records', async () => {
    const { ask, first, ref, hits, search, detail } = await fixture();
    search.mockResolvedValue([
      first,
      { ...hits[1]!, title: first.title, artistName: first.artistName },
    ]);
    const ambiguous = await ask({ ...request, limit: 1 });
    expect(ambiguous).toMatchObject({
      outcome: 'need_clarification',
      data: { ambiguous: true, sessions: [], lots: [ref, { lotId: hits[1]!.lotId }] },
    });
    expect(detail).not.toHaveBeenCalled();
    await expect(ask(request, { selectedLot: ref })).resolves.toMatchObject({
      outcome: 'answered',
    });
    await expect(
      ask(request, { selectedLot: { ...ref, recordVersion: 'f'.repeat(64) } }),
    ).rejects.toMatchObject({ code: 'CATALOGUE_CHANGED' });
    detail.mockResolvedValueOnce(null);
    await expect(ask(request, { selectedLot: ref })).rejects.toMatchObject({
      code: 'CATALOGUE_CHANGED',
    });
  });
  it('does not broaden an empty scope and only issues a similarity search after location', async () => {
    const { ask, ref, search, similar } = await fixture();
    const miss = await ask(request, {}, { q: '无此专场' });
    expect(miss).toMatchObject({ outcome: 'no_match', data: { lots: [] } });
    expect(search).not.toHaveBeenCalled();
    expect(await ask({ ...request, mode: 'similar' })).toMatchObject({
      outcome: 'answered',
      data: { mode: 'recommend', seedLot: ref },
    });
    expect(similar.mock.calls[0]?.[0]).toEqual(ref);
    search.mockResolvedValueOnce([]);
    await expect(ask(request)).resolves.toMatchObject({ outcome: 'no_match' });
  });
  it('identifies truncated result sets and preserves named session choices', async () => {
    const { ask, hits, search } = await fixture();
    search.mockResolvedValueOnce(hits.slice(0, 3));
    await expect(ask({ mode: 'list', limit: 2 })).resolves.toMatchObject({
      outcome: 'partial',
      data: { mode: 'list', total: 3 },
    });
    const scope = await ask(request, {}, { q: '书画' });
    expect(scope).toMatchObject({ outcome: 'need_clarification', data: { ambiguous: true } });
    expect(search).toHaveBeenCalledTimes(1);
  });
});
