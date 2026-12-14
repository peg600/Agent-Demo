import assert from 'node:assert/strict';
import test from 'node:test';
import sessions from '../../../apps/api/src/db/seeds/guardian-autumn-2026.json' with { type: 'json' };
import snapshot from './lots.json' with { type: 'json' };
import { lotRowSchema } from '../../../packages/contracts/dist/index.js';
import { checksum, toLot, verifyLot } from '../../../scripts/guardian-painting-batch.mjs';
import extra from './painting-30.json' with { type: 'json' };

test('each autumn painting session has one distinct public lot with a matching detail URL', () => {
  const paintingIds = sessions.filter((s) => s.category === 'painting').map((s) => s.id);
  assert.deepEqual(snapshot.lots.map((lot) => lot.sessionId).sort(), paintingIds.sort());
  assert.equal(new Set(snapshot.lots.map((lot) => lot.lotId)).size, paintingIds.length);
  for (const lot of snapshot.lots) {
    assert.match(lot.lotId, /^\d+$/);
    assert.ok(lot.artistName.trim() && lot.title.trim());
    const link = new URL(lot.sourceUrl);
    assert.equal(link.origin, new URL(snapshot.source).origin);
    assert.equal(link.pathname, '/auctions/item-detail');
    assert.deepEqual(Object.fromEntries(link.searchParams), {
      auctionId: snapshot.eventId.toUpperCase(),
      categoryId: lot.sessionId.toUpperCase(),
      itemCode: String(lot.itemCode),
    });
  }
});

test('the You Yu Tu fixture preserves the catalogue ID, author and separate evidence fields', () => {
  const lot = snapshot.lots.find((row) => row.itemCode === 2608);
  assert.equal(lot.lotId, '1126060272');
  assert.equal(lot.title, '有余图');
  assert.equal(lot.artistName, '齐白石');
  assert.match(lot.evidence.dedicatee, /孙定国/);
  assert.match(lot.evidence.provenance, /孙定国先生家属/);
  assert.match(lot.evidence.fish, /四尾/);
  assert.match(lot.evidence.negation, /不画/);
  assert.match(lot.evidence.age, /岁/);
});

test('the supplementary batch adds six unique lots per painting session and preserves the original sample', () => {
  assert.equal(extra.eventId, snapshot.eventId);
  assert.equal(extra.source, snapshot.source);
  assert.equal(extra.lots.length, 30);
  const all = [...snapshot.lots, ...extra.lots];
  for (const key of ['lotId', 'itemCode', 'sourceUrl'])
    assert.equal(new Set(all.map((row) => row[key])).size, 35);
  for (const session of sessions.filter((s) => s.category === 'painting'))
    assert.equal(extra.lots.filter((lot) => lot.sessionId === session.id).length, 6);
  for (const { sha256, ...lot } of extra.lots) {
    assert.match(sha256, /^[a-f0-9]{64}$/u);
    lotRowSchema.parse({ ...lot, eventId: extra.eventId, passages: [] });
  }
});

test('detail reconstruction checks identity and exact content without importing unrelated fields', () => {
  const {
    eventId,
    lots: [item],
  } = extra;
  const detail = {
    id: item.lotId,
    categoryId: item.sessionId.toUpperCase(),
    auctionId: eventId.toUpperCase(),
    itemCode: item.itemCode,
    author: '齐 白 石',
    name: '齐 白 石  荷塘双凫',
    description: '题　识<br>示例文字。<br>钤 印：某印<br><br>说明段落',
    finalPrice: 9999999,
  };
  const row = toLot(detail, item.sourceUrl);
  assert.deepEqual(row.passages, [
    { kind: 'inscription', quote: '示例文字。' },
    { kind: 'seal', quote: '某印' },
    { kind: 'description', quote: '说明段落' },
  ]);
  assert.equal(row.artistName, item.artistName);
  assert.equal(row.title, item.title);
  assert.equal('finalPrice' in row, false);
  const entry = { ...item, sha256: checksum(row) };
  assert.deepEqual(verifyLot(entry, detail), row);
  for (const change of [
    { withdraw: true },
    { id: '1' },
    { categoryId: extra.lots.at(-1).sessionId.toUpperCase() },
    { description: '文本已变更' },
    { description: '<div>unexpected markup</div>' },
  ])
    assert.throws(() => verifyLot(entry, { ...detail, ...change }));
  assert.throws(() => verifyLot({ ...entry, artistName: '错配' }, detail));
});
