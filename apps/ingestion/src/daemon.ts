import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { digest } from './queue-snapshot.js';
import { processFile } from './file-worker.js';
import type { IngestionQueue } from './queue-store.js';

const stateDir = fileURLToPath(new URL('../../../.local/ingestion-state/', import.meta.url));
const pulse = z.strictObject({
  at: z.number(),
  paused: z.boolean(),
  pid: z.int(),
  active: z.boolean(),
});
export function daemonState(url: string) {
  const target = new URL(url);
  const prefix = stateDir + digest([target.hostname, target.port, target.pathname]);
  async function write(suffix: string, object: object) {
    await mkdir(stateDir, { recursive: true });
    const file = prefix + suffix;
    const temp = file + '.' + process.pid + '.tmp';
    await writeFile(temp, JSON.stringify(object), { mode: 0o600 });
    await rename(temp, file);
  }
  async function paused() {
    try {
      return z
        .object({ paused: z.boolean() })
        .parse(JSON.parse(await readFile(prefix + '.control', 'utf8'))).paused;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return {
    paused,
    async setPause(value: boolean) {
      await write('.control', { paused: value });
      return { paused: value };
    },
    async health() {
      const current = pulse.parse(JSON.parse(await readFile(prefix + '.pulse', 'utf8')));
      if (current.at > Date.now() || Date.now() - current.at > 20000)
        throw new Error('Worker not ready');
      process.kill(current.pid, 0);
      return { ready: true, ...current };
    },
    async serve(queue: IngestionQueue, signal: AbortSignal, cleanup: () => Promise<void>) {
      const interval = z.coerce
        .number()
        .int()
        .min(250)
        .max(60000)
        .parse(process.env.INGESTION_POLL_MS ?? 1500);
      let active = false;
      const beat = async () => {
        await queue.health();
        await write('.pulse', { at: Date.now(), paused: await paused(), pid: process.pid, active });
      };
      await beat();
      const timer = setInterval(
        () => void beat().catch(() => console.error('Ingestion heartbeat failed')),
        5000,
      );
      let nextCleanup = 0;
      try {
        while (!signal.aborted) {
          if (!(await paused())) {
            const c = await queue.claim();
            if (c) {
              active = true;
              try {
                await processFile(queue, c);
              } finally {
                active = false;
              }
              continue;
            }
            if (Date.now() >= nextCleanup) {
              nextCleanup = Date.now() + 60000;
              await cleanup().catch(() => console.error('Pending ingestion cleanup will retry'));
            }
          }
          await delay(interval, undefined, { signal }).catch((e) => {
            if (!signal.aborted) throw e;
          });
        }
      } finally {
        clearInterval(timer);
      }
    },
  };
}
