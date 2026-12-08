import type { Page } from '@playwright/test';

type ObservedEvent = {
  conversationSeq: number;
  runId: string;
  seq: number;
  type: string;
  taskId: string | null;
  message: string | null;
};

type Connection = {
  after: number;
  events: ObservedEvent[];
  idle: boolean;
  closed: boolean;
};

declare global {
  interface Window {
    streamProbe: { connections: Connection[]; disconnect(): void };
  }
}

// Observe the actual browser response without changing the frames or the
// production reader. disconnect() aborts the underlying HTTP request.
export async function observeConversationStream(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    let current: AbortController | undefined;
    const connections: Connection[] = [];
    window.streamProbe = { connections, disconnect: () => current?.abort() };
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!/^\/api\/conversations\/[\w-]+\/events$/.test(url.pathname))
        return original(input, init);
      const connection: Connection = {
        after: Number(url.searchParams.get('after')),
        events: [],
        idle: false,
        closed: false,
      };
      connections.push(connection);
      current = new AbortController();
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      const response = await original(input, {
        ...init,
        signal: signal ? AbortSignal.any([signal, current.signal]) : current.signal,
      });
      const reader = response.clone().body!.pipeThrough(new TextDecoderStream()).getReader();
      void (async () => {
        let buffer = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += value;
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop()!;
            for (const frame of frames) {
              const lines = frame.split(/\r?\n/);
              if (lines.includes('event: idle')) connection.idle = true;
              if (lines.includes('event: run-event')) {
                const data = lines.find((line) => line.startsWith('data: '));
                if (data) connection.events.push(JSON.parse(data.slice(6)));
              }
            }
          }
        } catch {
          // The disconnect scenario aborts a real in-flight body read.
        } finally {
          connection.closed = true;
          reader.releaseLock();
        }
      })();
      return response;
    };
  });
}
