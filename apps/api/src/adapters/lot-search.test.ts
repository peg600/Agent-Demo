import { describe, expect, it, vi } from 'vitest';
import { lotDocumentId, type LotDocument, type LotReference } from '@gard/contracts';
import { stageLots } from '../../../ingestion/src/lots.js';
import { autumnSample } from '../../../ingestion/src/lots-sample.js';
import { createLotSearch, type LotReadSource } from './lot-search.js';

const signal = new AbortController().signal;
function payload(docs: LotDocument[]) {
  return {
    timed_out: false,
    _shards: { failed: 0 },
    hits: {
      hits: docs.map((doc) => ({ _id: lotDocumentId(doc), _source: doc })),
    },
  };
}
const reference = ({ lotId, recordVersion }: LotReference) => ({ lotId, recordVersion });
async function fixture(duplicateTitle = false) {
  const { rows, parents } = await autumnSample();
  if (duplicateTitle) rows[1]!.title = rows[0]!.title;
  const staged: LotDocument[] = [];
  const embed = vi.fn<(text: string) => Promise<number[]>>(async (text) =>
    text.includes('游鱼') ? [1, 0] : [0, 1],
  );
  const embedding = { model: 'test-embedding', dimensions: 2, embed };
  await stageLots(
    rows,
    parents,
    {
      async get() {
        return null;
      },
      async put(_index, _id, doc) {
        staged.push(doc);
      },
    },
    signal,
    embedding,
  );
  const first = staged[0]!;
  const released = staged.map(reference);
  const active = vi.fn(async () => released);
  // Deliberately return unrelated rows to check read-side enforcement in addition to the DSL.
  const search = vi.fn<LotReadSource['search']>(async () => payload(staged));
  const client = createLotSearch({ active, search }, embedding);
  embed.mockClear();
  return { staged, released, first, active, search, client, embed };
}

describe('isolated lot read adapter', () => {
  it('keeps authorship separate from provenance, preserves negation and exposes no vectors', async () => {
    const { first, search, client } = await fixture();
    expect(await client.search({ artistName: '孙定国' }, signal)).toEqual([]);
    expect(await client.search({ artistName: '白石老人' }, signal)).toEqual([]);
    const result = await client.locate({ artistName: '齐白石', title: '有余图' }, signal);
    expect(result.outcome).toBe('selected');
    if (result.outcome !== 'selected') throw new Error('missing lot');
    expect(result.lot).toMatchObject({
      lotId: '1126060272',
      itemCode: 2608,
      artistName: '齐白石',
      creationYear: undefined,
    });
    const ref = reference(result.lot);
    search.mockResolvedValueOnce(payload([first]));
    const detail = await client.detail(ref, signal);
    expect(detail?.recordVersion).toBe(result.lot.recordVersion);
    expect(detail).not.toHaveProperty('vector');
    expect(detail?.passages).toEqual([
      { kind: 'dedicatee', quote: '上款“定国同志”即孙定国' },
      { kind: 'provenance', quote: '本幅直接征集自孙定国先生家属' },
      { kind: 'depiction', quote: '绘游鱼四尾' },
      { kind: 'negation', quote: '不画一笔水' },
      { kind: 'age', quote: '九十五岁' },
    ]);
    expect(search.mock.calls.at(-1)![1].query).toEqual({ ids: { values: [lotDocumentId(first)] } });
  });

  it('does not resolve a title collision by choosing the highest rank or a limit of one', async () => {
    const { client, first } = await fixture(true);
    const result = await client.locate({ title: first.title, limit: 1 }, signal);
    expect(result).toMatchObject({ outcome: 'ambiguous' });
    if (result.outcome === 'ambiguous') expect(result.matches).toHaveLength(2);
    await expect(client.locate({ title: '未收录作品' }, signal)).resolves.toEqual({
      outcome: 'no_match',
      matches: [],
    });
  });

  it('uses the same scope, exact fields and exclusions in both channels and fuses by lot ID', async () => {
    const { client, first, embed, search, staged } = await fixture();
    const { eventId, sessionId, artistName, title, itemCode } = first;
    const exclude = [staged[1]!.lotId];
    const rows = await client.search(
      {
        eventId,
        sessionId,
        artistName,
        title,
        itemCode,
        exclude,
        text: '四尾',
        semanticText: '游鱼',
      },
      signal,
    );
    expect(rows.map((d) => d.lotId)).toEqual([first.lotId]);
    expect(embed).toHaveBeenCalledExactlyOnceWith('游鱼', signal);
    expect(search).toHaveBeenCalledTimes(2);
    const scoped = {
      must_not: [{ terms: { lotId: exclude } }],
      must: [{ multi_match: { query: '四尾', operator: 'and' } }],
      filter: expect.arrayContaining([
        { ids: { values: staged.map(lotDocumentId) } },
        { term: { eventId } },
        { term: { sessionId } },
        { term: { artistName } },
        { term: { itemCode } },
        { term: { 'title.exact': title } },
      ]),
    };
    const calls = search.mock.calls;
    expect(calls.map(([index]) => index)).toEqual(['auction_lots_read', 'auction_lots_read']);
    expect(calls[0]![1].query).toMatchObject({
      script_score: {
        query: { bool: scoped },
        script: { params: { v: [1, 0] } },
      },
    });
    expect(calls[1]![1].query).toMatchObject({
      bool: {
        ...scoped,
        must: [...scoped.must, { multi_match: { query: '游鱼' } }],
      },
    });
    expect(() => client.search({ index: 'ragflow' }, signal)).toThrow();
  });

  it('uses the reference vector without embedding again and excludes the seed and caller exclusions', async () => {
    const { client, first, search, embed, staged } = await fixture();
    search.mockResolvedValueOnce(payload([first]));
    const other = staged[1]!.lotId;
    const rows = await client.similar(reference(first), { exclude: [other] }, signal);
    expect(rows.map((row) => row.lotId)).toEqual(staged.slice(2).map((d) => d.lotId));
    expect(embed).not.toHaveBeenCalled();
    expect(search.mock.calls[1]![1].query).toMatchObject({
      script_score: {
        query: { bool: { must_not: [{ terms: { lotId: [other, first.lotId] } }] } },
        script: { params: { v: first.vector } },
      },
    });
  });

  it('revalidates live versions after retrieval and closes the empty-allowlist path', async () => {
    const { client, first, active, released, search } = await fixture();
    active.mockResolvedValueOnce(released).mockResolvedValueOnce(released.slice(1));
    expect(await client.search({ title: first.title }, signal)).toEqual([]);
    const old = reference(first);
    released[0] = { ...old, recordVersion: 'f'.repeat(64) };
    expect(await client.detail(old, signal)).toBeNull();
    expect(await client.search({ title: first.title }, signal)).toEqual([]);
    released.length = 0;
    search.mockClear();
    expect(await client.search({}, signal)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects content drift and a missing active record, but hides a concurrent withdrawal', async () => {
    const { client, first, active, released, search } = await fixture();
    const ref = reference(first);
    search
      .mockResolvedValueOnce(payload([{ ...first, artistName: 'other' }]))
      .mockResolvedValueOnce(payload([]))
      .mockResolvedValueOnce(payload([first]));
    await expect(client.detail(ref, signal)).rejects.toThrow('identity');
    await expect(client.detail(ref, signal)).rejects.toThrow('unavailable');
    active.mockResolvedValueOnce(released).mockResolvedValueOnce([]);
    await expect(client.detail(ref, signal)).resolves.toBeNull();
  });

  it('fails on timeout, partial shards or an invalid association instead of reporting no match', async () => {
    const { client, first, search } = await fixture();
    search
      .mockResolvedValueOnce({ ...payload([]), timed_out: true })
      .mockResolvedValueOnce({ ...payload([]), _shards: { failed: 1 } })
      .mockResolvedValueOnce(payload([{ ...first, sessionId: 'gd-2026-cn006-008-029' }]));
    for (let i = 0; i < 3; i++) await expect(client.search({}, signal)).rejects.toThrow();
  });
});
