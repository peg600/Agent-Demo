import { z } from 'zod';
import { readSnapshot } from './queue-snapshot.js';
import { openQueue } from './queue-store.js';
import { drain } from './queue-worker.js';

const command = z.union([
  z.tuple([z.literal('health')]),
  z.tuple([z.enum(['enqueue', 'worker'])]),
  z.tuple([z.enum(['enqueue', 'worker', 'status', 'issues', 'cancel']), z.uuid()]),
  z.tuple([z.literal('retry'), z.uuid(), z.uuid()]),
]);

async function main(args: z.infer<typeof command>) {
  const [action, id, item] = args;
  const queue = openQueue(
    process.env.GARD_E2E_DATABASE_URL,
    Number(process.env.INGESTION_LEASE_SECONDS ?? 60),
  );
  try {
    switch (action) {
      case 'health':
        return await queue.health();
      case 'enqueue':
        return await queue.status(await queue.enqueue(await readSnapshot(), id));
      case 'worker':
        return await drain(queue, await readSnapshot(), id);
      case 'status':
        return await queue.status(id);
      case 'issues':
        return { jobId: id, issues: await queue.issues(id) };
      case 'cancel':
        return { changed: await queue.cancel(id), ...(await queue.status(id)) };
      case 'retry':
        return { changed: await queue.retry(id, item), ...(await queue.status(id)) };
    }
  } finally {
    await queue.close();
  }
}

const parsed = command.safeParse(process.argv.slice(2));
if (!parsed.success) {
  console.error(
    'Usage: queue health | enqueue [requestUUID] | worker [jobUUID] | status|issues|cancel <jobUUID> | retry <jobUUID> <itemUUID>',
  );
  process.exitCode = 1;
} else {
  try {
    console.info(JSON.stringify(await main(parsed.data)));
  } catch {
    console.error('入库操作失败。请核对 GARD_E2E_DATABASE_URL、隔离库迁移、租期、快照及作业标识。');
    process.exitCode = 1;
  }
}
