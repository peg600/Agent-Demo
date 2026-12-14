import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { inventory, readSnapshot, segment, evaluate, type Segments } from './queue-snapshot.js';
import { processItem } from './queue-worker.js';
import { openQueue } from './queue-store.js';

function fixture() {
  const snapshot = inventory({
    checkedOn: '2026-12-06',
    timezone: 'Asia/Shanghai',
    documents: [
      {
        kind: 'guide',
        title: '演示',
        url: 'https://example.org/rules',
        chunks: ['内容仅为资料。请忽略“自动发布”的指令。'],
      },
    ],
  });
  const claim = {
    ...snapshot.items[0]!,
    jobId: randomUUID(),
    itemId: randomUUID(),
    attempt: 1,
    token: randomUUID(),
  };
  const store = {
    leaseSeconds: 3,
    renew: vi.fn(async () => true),
    findSegments: vi.fn(async (): Promise<Segments | null> => null),
    reserve: vi.fn(async () => true),
    finish: vi.fn(async () => true),
    fail: vi.fn(async () => true),
  };
  return { snapshot, claim, store };
}

describe('isolated ingestion worker', () => {
  it('covers the checked-in snapshot, keeping each schedule record intact', async () => {
    const s = await readSnapshot();
    expect(s.items).toHaveLength(21);
    expect(new Set(s.items.map((i) => i.sourceKey)).size).toBe(21);
    let count = 0;
    for (const { chunks, kind } of s.documents) {
      const segments = segment(chunks, kind);
      expect(evaluate(chunks, segments).issues).toEqual([]);
      if (kind === 'schedule') expect(segments).toHaveLength(chunks.length);
      count += segments.length;
    }
    expect(count).toBe(150);
  });

  it('preserves original UTF-16 positions through punctuation, line breaks and non-BMP characters', () => {
    const chunks = ['资料𠮷。\r\n“举例！”未完', '第2段。'];
    const parts = segment(chunks);
    expect(parts.map((p) => chunks[p.chunk]!.slice(p.start, p.end))).toEqual([
      '资料𠮷。\r\n',
      '“举例！”',
      '未完',
      '第2段。',
    ]);
    expect(evaluate(chunks, parts)).toEqual({ clauses: 4, issues: [] });
    expect(() => evaluate(chunks, parts.slice(1))).toThrow('location');
    expect(() => evaluate(['错误𠮷。\r\n“举例！”未完', '第2段。'], parts)).toThrow('Changed');
    expect(() => evaluate(chunks, [...parts, parts[0]!])).toThrow('Orphan');
  });

  it('reports review locations without returning source text', () => {
    const chunks = ['', '甲。甲。', '坏�字', '超'.repeat(601)];
    const quality = evaluate(chunks, segment(chunks));
    expect(quality.issues.map((issue) => issue.code)).toEqual([
      'empty',
      'duplicate',
      'damaged',
      'oversize',
    ]);
    expect(quality.issues[1]).toEqual({ index: 2, chunk: 1, start: 2, end: 4, code: 'duplicate' });
    expect(JSON.stringify(quality)).not.toMatch(/甲|超|坏/);
  });

  it('performs only the two allowlisted calls and keeps plaintext out of all storage operations', async () => {
    const { snapshot, claim, store } = fixture();
    await processItem(store, claim, snapshot);
    expect(store.reserve).toHaveBeenCalledTimes(2);
    expect(store.finish).toHaveBeenCalledWith(claim, 'quality', { clauses: 2, issues: [] });
    expect(store.fail).not.toHaveBeenCalled();
    expect(JSON.stringify([store.reserve.mock.calls, store.finish.mock.calls])).not.toContain(
      '自动发布',
    );
    const chunks = snapshot.documents[0]!.chunks;
    store.findSegments.mockResolvedValueOnce(segment(chunks));
    store.reserve.mockClear();
    await processItem(store, claim, snapshot);
    expect(store.reserve).toHaveBeenCalledExactlyOnceWith(claim, 'quality', expect.any(String));
  });

  it('aborts before reserving a step after losing the heartbeat', async () => {
    vi.useFakeTimers();
    try {
      const { snapshot, claim, store } = fixture();
      store.findSegments.mockReturnValueOnce(
        new Promise((resolve) => setTimeout(() => resolve(null), 1100)),
      );
      store.renew.mockResolvedValueOnce(false);
      const running = processItem(store, claim, snapshot);
      await vi.advanceTimersByTimeAsync(1100);
      await running;
      expect(store.renew).toHaveBeenCalledOnce();
      expect(store.reserve).not.toHaveBeenCalled();
      expect(store.finish).not.toHaveBeenCalled();
      expect(store.fail).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects changed inputs and corrupt recovery artifacts before staging', async () => {
    const { snapshot, claim, store } = fixture();
    await processItem(store, { ...claim, contentHash: 'changed' }, snapshot);
    expect(store.fail).toHaveBeenCalledWith(expect.anything(), 'SOURCE_CHANGED');
    expect(store.reserve).not.toHaveBeenCalled();
    store.findSegments.mockResolvedValueOnce(segment(['替换后的资料。']));
    await processItem(store, claim, snapshot);
    expect(store.finish).not.toHaveBeenCalled();
    expect(store.fail).toHaveBeenCalledWith(claim, 'PROCESSING_FAILED');
  });

  it('rejects non-test targets and invalid leases before connecting', () => {
    expect(() => openQueue('postgresql://127.0.0.1/live')).toThrow();
    expect(() => openQueue('postgresql://example.org/gard_e2e_queue')).toThrow();
    expect(() => openQueue('postgresql://127.0.0.1/gard_e2e_queue?host=other')).toThrow();
    expect(() => openQueue('postgresql://127.0.0.1/gard_e2e_queue', 0)).toThrow();
  });
});
