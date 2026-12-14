import { describe, it, expect } from 'vitest';
import { lotRowSchema } from '@gard/contracts';
import { autumnSample } from './lots-sample.js';
import { parseLots, readLots } from './lot-input.js';
import { inventoryNames } from './lot-local.js';

const header = 'eventId,sessionId,lotId,itemCode,artistName,title,sourceUrl,creationYear,catalogue';
describe('public catalogue batches', () => {
  it('reads quoted multiline CSV, keeps evidence verbatim and retains string IDs', async () => {
    const { rows } = await autumnSample();
    const r = rows[0]!;
    const csv = `\uFEFF${header}\r\n${r.eventId},${r.sessionId},12345678901234567890123,${r.itemCode},${r.artistName},"${r.title},甲",${r.sourceUrl},,"上款：""定国""同志\r\n来源：藏家家属\n不画一笔水"\r\n`;
    const parsed = lotRowSchema.parse(parseLots(csv, '.csv')[0]);
    expect(parsed).toMatchObject({
      lotId: '12345678901234567890123',
      itemCode: r.itemCode,
      title: '有余图,甲',
      passages: [
        { kind: 'dedicatee', quote: '上款："定国"同志' },
        { kind: 'provenance', quote: '来源：藏家家属' },
        { kind: 'description', quote: '不画一笔水' },
      ],
    });
    expect(parsed.creationYear).toBeUndefined();
    expect(parseLots(JSON.stringify([parsed]), '.json')).toEqual([parsed]);
    expect(await readLots('sample')).toHaveLength(5);
  });
  it('rejects ambiguous structure; invalid data rows stay in their original position', () => {
    expect(() => parseLots(header + '\n"not closed', '.csv')).toThrow();
    expect(() => parseLots(header + '\n"early"abc', '.csv')).toThrow();
    expect(() => parseLots(header.replace('title', 'artistName') + '\n1', '.csv')).toThrow();
    expect(() => parseLots('[]', '.json')).toThrow();
    expect(() => parseLots('[]', '.xls')).toThrow();
    expect(parseLots(header + '\n1,2\n1,2,3,4,5,6,7,,', '.csv')).toMatchObject([
      null,
      { itemCode: 4 },
    ]);
  });
  it('never targets the daily index by default or while using an isolated database', () => {
    const daily = 'postgresql://127.0.0.1:5433/gard_agent';
    expect(() => inventoryNames(daily)).toThrow();
    expect(inventoryNames(daily, true).alias).toBe('auction_lots_read');
    expect(inventoryNames('postgresql://127.0.0.1:5433/gard_e2e_test', true).alias).toBe(
      'gard_e2e_test_lots_read',
    );
    expect(() => inventoryNames('postgresql://remote.example:5433/gard_agent', true)).toThrow();
  });
});
