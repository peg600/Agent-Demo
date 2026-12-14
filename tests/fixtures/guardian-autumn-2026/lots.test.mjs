import assert from 'node:assert/strict';
import test from 'node:test';
import sessions from '../../../apps/api/src/db/seeds/guardian-autumn-2026.json' with { type: 'json' };
import snapshot from './lots.json' with { type: 'json' };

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
