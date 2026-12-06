import type { FastifyReply } from 'fastify';
import type { RunEvent } from '@gard/contracts';

export interface StreamPage<T extends RunEvent> {
  data: T[];
  latestCursor: number;
  active: boolean;
  expiresAt: Date;
  lastActivityAt: Date;
}

type EventStream<T extends RunEvent> = {
  reply: FastifyReply;
  after: number;
  read: (cursor: number) => Promise<StreamPage<T>>;
  sequence: (event: T) => number;
  subscribe: (wake: () => void) => Promise<() => void>;
  streams: Set<() => void>;
  clock: () => Date;
  // Older run-scoped clients complete immediately at a terminal state.
  idleMs: number;
};

export async function streamEvents<T extends RunEvent>(options: EventStream<T>) {
  const { reply, read, sequence, clock, streams } = options;
  let cursor = options.after;
  let closed = false;
  let dirty: boolean;
  let wake: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  const notify = () => {
    dirty = true;
    wake?.();
  };
  const close = () => {
    closed = true;
    wake?.();
    if (reply.sent && !reply.raw.writableEnded) reply.raw.end();
  };
  streams.add(close);
  reply.raw.once('close', close);

  async function write(value: string) {
    if (closed || reply.raw.write(value)) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        reply.raw.off('drain', done);
        reply.raw.off('close', done);
        resolve();
      };
      const timer = setTimeout(() => {
        reply.raw.destroy();
        close();
        done();
      }, 15_000);
      reply.raw.once('drain', done);
      reply.raw.once('close', done);
    });
  }

  try {
    // Subscribe before the first read. A commit racing that read leaves dirty set
    // and is caught by the next read, even if multiple notifications coalesce.
    unsubscribe = await options.subscribe(notify);
    if (closed) return;
    dirty = false;
    let batch = await read(cursor);
    if (closed) return;
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    await write('retry: 2000\n\n');
    let idleSince = Date.now();
    let nextHeartbeat = Date.now() + 15_000;
    while (!closed) {
      if (clock() >= batch.expiresAt) break;
      for (const event of batch.data) {
        const id = sequence(event);
        if (id <= cursor) continue;
        await write(`id: ${id}\nevent: run-event\ndata: ${JSON.stringify(event)}\n\n`);
        if (closed) return;
        cursor = id;
      }
      if (dirty || cursor < batch.latestCursor) {
        dirty = false;
        const previous = batch;
        batch = await read(cursor);
        if (previous.active || batch.data.length || batch.lastActivityAt > previous.lastActivityAt)
          idleSince = Date.now();
        continue;
      }
      const now = Date.now();
      const idleRemaining = batch.active ? Infinity : options.idleMs - (now - idleSince);
      if (idleRemaining <= 0) {
        if (options.idleMs > 0) await write('event: idle\ndata: {}\n\n');
        break;
      }
      if (now >= nextHeartbeat) {
        await write(': heartbeat\n\n');
        nextHeartbeat = Date.now() + 15_000;
        continue;
      }
      const waitMs = Math.min(idleRemaining, nextHeartbeat - now, +batch.expiresAt - +clock());
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, waitMs));
        wake = done;
      });
    }
  } finally {
    unsubscribe?.();
    streams.delete(close);
    reply.raw.off('close', close);
    close();
  }
}
