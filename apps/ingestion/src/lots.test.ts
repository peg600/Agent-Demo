import { describe, expect, it, vi } from 'vitest';
import { lotStagingIndex, type LotDocument } from '@gard/contracts';
import { autumnSample } from './lots-sample.js';
import { lotCandidateMapping, stageLots, type LotCandidateStore } from './lots.js';

const signal = new AbortController().signal;
function memory() {
  const records = new Map<string, LotDocument>();
  const store: LotCandidateStore = {
    async get(index, id) {
      expect(index).toBe(lotStagingIndex);
      return records.get(id) ?? null;
    },
    async put(index, id, doc) {
      expect(index).toBe(lotStagingIndex);
      records.set(id, doc);
    },
    async cachedVector(_index, key) {
      return [...records.values()].find((d) => d.embeddingKey === key)?.vector ?? null;
    },
  };
  return { store, records };
}

describe('offline text lot staging', () => {
  it('stages all five records once and reuses artwork embeddings across metadata corrections', async () => {
    const { rows, parents } = await autumnSample();
    const { store, records } = memory();
    const embed = vi.fn<(text: string) => Promise<number[]>>(async () => [0.4, 0.1]);
    const model = { model: 'fixture-v1', dimensions: 2, embed };
    const stage = () => stageLots(rows, parents, store, signal, model);
    expect((await stage()).map((r) => r.status)).toEqual(Array(5).fill('staged'));
    expect((await stage()).map((r) => r.status)).toEqual(Array(5).fill('unchanged'));
    expect(embed).toHaveBeenCalledTimes(5);
    expect(embed.mock.calls[0]![0]).toBe('有余图\n绘游鱼四尾');
    expect(records.size).toBe(5);
    const first = rows[0]!;
    first.passages.push({ kind: 'inscription', quote: '测试\r\n  著录\u3000段落' });
    expect((await stage()).map((r) => r.status)).toEqual(['staged', ...Array(4).fill('unchanged')]);
    expect(records.size).toBe(6);
    expect(embed).toHaveBeenCalledTimes(5);
    const corrected = [...records.values()].at(-1)!;
    expect(corrected.catalogueText).toContain('测试\n 著录 段落');
    expect(corrected.passages.at(-1)!.quote).toBe('测试\r\n  著录\u3000段落');
    first.passages.push({ kind: 'description', quote: '单件文本变更' });
    await stage();
    expect(embed).toHaveBeenCalledTimes(6);
    expect(records.size).toBe(7);
    model.model = 'fixture-v2';
    await stage();
    expect(embed).toHaveBeenCalledTimes(11);
    expect(lotCandidateMapping(2)).toMatchObject({
      index: 'auction_lots_stage_v1',
      mappings: {
        dynamic: 'strict',
        properties: {
          vector: { type: 'dense_vector', dims: 2, index: false },
          artistName: { type: 'keyword' },
          title: { type: 'text', fields: { exact: { type: 'keyword' } } },
        },
      },
    });
  });

  it('rejects conflicting IDs, same session/code pairs and mismatched links before writing', async () => {
    const { rows, parents } = await autumnSample();
    const [a, b, c, d, e] = rows;
    const { store, records } = memory();
    parents.delete(c!.sessionId);
    const report = await stageLots(
      [
        a,
        { ...a, title: '同 ID 不同内容' },
        b,
        { ...b, lotId: '5555' },
        c,
        { ...d, sourceUrl: a!.sourceUrl },
        { ...d, eventId: 'gd-2025-cn003' },
        { ...d, sourceUrl: d!.sourceUrl + '&itemCode=4567' },
        e,
        e,
      ],
      parents,
      store,
      signal,
    );
    expect(report.map((r) => ('reason' in r ? r.reason : r.status))).toEqual([
      'conflict',
      'conflict',
      'conflict',
      'conflict',
      'association',
      'shape',
      'shape',
      'shape',
      'staged',
      'duplicate',
    ]);
    expect(report.map((r) => r.row)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(records.size).toBe(1);
  });

  it('keeps a failing row local and refuses incompatible vectors or silent record drift', async () => {
    const { rows, parents } = await autumnSample();
    const { store, records } = memory();
    const model = {
      model: 'fixture',
      dimensions: 2,
      embed: vi.fn(async () => [0, 1]).mockResolvedValueOnce([0, 0]),
    };
    const stage = () => stageLots(rows.slice(0, 2), parents, store, signal, model);
    expect(await stage()).toMatchObject([
      { row: 1, status: 'failed', reason: 'embedding' },
      { row: 2, status: 'staged' },
    ]);
    expect(await stage()).toMatchObject([{ status: 'staged' }, { status: 'unchanged' }]);
    expect(model.embed).toHaveBeenCalledTimes(3);
    const doc = records.values().next().value!;
    doc.catalogueText = 'changed';
    expect(await stage()).toMatchObject([
      { status: 'unchanged' },
      { status: 'failed', reason: 'storage' },
    ]);
  });

  it('does not write after cancellation, even if the embedding provider ignores it', async () => {
    const { rows, parents } = await autumnSample();
    const { store, records } = memory();
    const abort = new AbortController();
    const stage = stageLots(rows, parents, store, abort.signal, {
      model: 'fixture',
      dimensions: 2,
      async embed() {
        abort.abort();
        return [0, 1];
      },
    });
    await expect(stage).rejects.toMatchObject({ name: 'AbortError' });
    expect(records.size).toBe(0);
  });
});
