import test from 'node:test';
import assert from 'node:assert/strict';
import gold from './lot-retrieval-gold.json' with { type: 'json' };
import sample from './lots.json' with { type: 'json' };
import batch from './painting-30.json' with { type: 'json' };
import { quality } from '../../../scripts/lot-eval.mjs';

test('fixed catalogue questions resolve to reviewed IDs, include multiple relevant items and never repeat', () => {
  const ids = new Set([...sample.lots, ...batch.lots].map((r) => r.lotId));
  assert.equal(new Set(gold.map((r) => r.query)).size, gold.length);
  assert.ok(gold.some((r) => r.relevant.length > 1));
  for (const item of gold) {
    assert.ok(item.query.trim().length);
    assert.ok(item.relevant.every((id) => ids.has(id)));
    assert.deepEqual(quality(item.relevant, item.relevant, 5), { recall: 1, ndcg: 1 });
  }
});
test('binary NDCG discounts late hits, Recall counts unique IDs, rank cutoff is enforced', () => {
  assert.deepEqual(quality(['x', 'a', 'a', 'b'], ['a', 'b'], 2), {
    recall: 0.5,
    ndcg: 1 / Math.log2(3) / (1 + 1 / Math.log2(3)),
  });
  assert.deepEqual(quality(['a', 'a', 'b'], ['a', 'b'], 3), { recall: 1, ndcg: 1 });
  assert.deepEqual(quality(['x', 'y'], ['a'], 2), { recall: 0, ndcg: 0 });
  assert.throws(() => quality(['x'], [], 2));
  assert.throws(() => quality(['x'], ['x', 'x'], 2));
});
