import { fileReport } from './file-report.js';
import { daemonState } from './daemon.js';
import { z } from 'zod';
import {
  bootstrapKnowledge,
  disposeDataset,
  recoverDataset,
  disposeDocument,
  verifyCandidate,
} from './document-index.js';
import { drainFiles, enqueueFiles } from './file-worker.js';
import { openQueue } from './queue-store.js';
import { openReleases } from './releases.js';

const releaseId = z.string().regex(/^[a-f0-9]{64}$/u);
const command = z.union([
  z.tuple([
    z.enum(['bootstrap', 'list', 'worker', 'cleanup', 'serve', 'health', 'pause', 'resume']),
  ]),
  z.tuple([z.literal('enqueue'), z.string()]),
  z.tuple([z.literal('enqueue'), z.string(), z.uuid()]),
  z.tuple([z.enum(['worker', 'status', 'cancel']), z.uuid()]),
  z.tuple([z.literal('revise'), z.uuid(), z.string()]),
  z.tuple([z.literal('retry'), z.uuid(), z.uuid()]),
  z.tuple([z.enum(['show', 'approve', 'publish', 'withdraw']), releaseId]),
]);
async function run([action, id, request]: z.infer<typeof command>) {
  const allowLocal = process.env.GARD_RELEASE_LOCAL === '1';
  if (allowLocal && process.env.GARD_E2E_DATABASE_URL)
    throw new Error('Choose either local or isolated database');
  const url = allowLocal ? process.env.DATABASE_URL : process.env.GARD_E2E_DATABASE_URL;
  const queue = openQueue(url, Number(process.env.INGESTION_LEASE_SECONDS ?? 60), { allowLocal });
  const releases = openReleases(url, allowLocal);
  const state = daemonState(url!);
  const cleanup = async () => ({
    retired: await releases.cleanup('document', disposeDocument),
    cancelled: await queue.disposeCancelled(disposeDataset, recoverDataset),
  });
  try {
    switch (action) {
      case 'revise':
        return { jobId: await enqueueFiles(queue, request, undefined, undefined, id) };
      case 'health':
        await queue.health();
        return await state.health();
      case 'pause':
      case 'resume':
        return await state.setPause(action === 'pause');
      case 'serve': {
        const stop = new AbortController();
        process.once('SIGINT', () => stop.abort());
        process.once('SIGTERM', () => stop.abort());
        await state.serve(queue, stop.signal, async () => {
          await cleanup();
        });
        return { stopped: true };
      }
      case 'bootstrap':
        return await bootstrapKnowledge(releases);
      case 'list':
        return { documents: await releases.listDocuments() };
      case 'enqueue':
        return { jobId: await enqueueFiles(queue, id, request) };
      case 'worker':
        return await drainFiles(queue, id, undefined, state.paused);
      case 'status':
        return await fileReport(queue, id);
      case 'retry':
        return { changed: await queue.retry(id, request) };
      case 'cancel':
        return { changed: await queue.cancel(id) };
      case 'cleanup':
        return await cleanup();
    }
    const row = await releases.get(id);
    if (row.kind !== 'document') throw new Error('Wrong kind');
    switch (action) {
      case 'show':
        return row;
      case 'approve':
        return await releases.approve(id);
      case 'publish':
        return await releases.publish(id, (r) => verifyCandidate(r, AbortSignal.timeout(60000)));
      case 'withdraw':
        return { changed: await releases.withdraw(id) };
    }
  } finally {
    await Promise.all([queue.close(), releases.close()]);
  }
}

const parsed = command.safeParse(process.argv.slice(2));
if (!parsed.success) {
  console.error(
    'release bootstrap | list | enqueue <inbox.json> [requestUUID] | revise <priorItem> <new.json> | serve | health | pause | resume | worker [jobUUID] | status|cancel <jobUUID> | retry <jobUUID> <itemUUID> | show|approve|publish|withdraw <releaseId> | cleanup',
  );
  process.exitCode = 1;
} else {
  try {
    const result = await run(parsed.data);
    console.info(JSON.stringify(result));
    if (result && 'failed' in result && result.failed) process.exitCode = 1;
  } catch {
    console.error('文件入库操作失败。请核对本机数据库、服务、输入文件、版本状态和生效期限。');
    process.exitCode = 1;
  }
}
