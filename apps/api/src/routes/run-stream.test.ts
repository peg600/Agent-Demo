import { EventEmitter } from 'node:events';
import type { FastifyReply } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunEvent } from '@gard/contracts';
import { streamEvents, type StreamPage } from './run-stream.js';

afterEach(() => vi.useRealTimers());

it('heartbeats without reading PostgreSQL and starts the idle timer after the active run settles', async () => {
  vi.useFakeTimers();
  const raw = Object.assign(new EventEmitter(), {
    writeHead: vi.fn(),
    write: vi.fn(() => true),
    end: vi.fn(),
  });
  const page: StreamPage<RunEvent> = {
    data: [],
    active: true,
    latestCursor: 0,
    lastActivityAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000),
  };
  const read = vi.fn(async () => ({ ...page }));
  const unsubscribe = vi.fn();
  let notify!: () => void;
  const finished = streamEvents({
    reply: { raw, sent: true, hijack: vi.fn() } as unknown as FastifyReply,
    after: 0,
    clock: () => new Date(),
    idleMs: 120_000,
    streams: new Set(),
    read,
    sequence: (event) => event.seq,
    subscribe: async (wake) => {
      notify = wake;
      return unsubscribe;
    },
  });
  await vi.advanceTimersByTimeAsync(121_000);
  expect(read).toHaveBeenCalledTimes(1);
  expect(raw.write).toHaveBeenCalledWith(': heartbeat\n\n');
  expect(raw.end).not.toHaveBeenCalled();

  page.active = false;
  notify();
  await vi.advanceTimersByTimeAsync(119_999);
  expect(raw.end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await finished;
  expect(read).toHaveBeenCalledTimes(2);
  expect(raw.write).toHaveBeenCalledWith('event: idle\ndata: {}\n\n');
  expect(unsubscribe).toHaveBeenCalledOnce();
});
