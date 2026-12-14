import { createAgentRuntime, defineTool } from '@gard/agent-runtime';
import { z } from 'zod';
import {
  digest,
  strategy,
  segment,
  evaluate,
  qualitySchema,
  segmentsSchema,
  type Segments,
  type Quality,
  type Snapshot,
} from './queue-snapshot.js';
import type { Claim, IngestionQueue, Stage } from './queue-store.js';

type StepStore = Pick<
  IngestionQueue,
  'leaseSeconds' | 'renew' | 'reserve' | 'findSegments' | 'finish' | 'fail'
>;

export function segmentationHash(c: Claim) {
  return digest([strategy, 'segment', c.sourceKey, c.contentHash]);
}

export async function runStep<T extends Segments | Quality>(
  queue: StepStore,
  c: Claim,
  stage: Stage,
  inputHash: string,
  signal: AbortSignal,
  outputSchema: z.ZodType<T>,
  execute: () => T,
  version = strategy,
) {
  // A reference is sufficient. Neither model inputs nor traces receive raw text.
  const tool = defineTool({
    name: stage,
    roles: ['ingestion'],
    inputSchema: z.strictObject({ itemId: z.literal(c.itemId), inputHash: z.literal(inputHash) }),
    outputSchema,
    async execute() {
      return execute();
    },
  });
  const runtime = createAgentRuntime(
    {
      name: 'ingestion',
      promptVersion: version,
      allowedTools: [stage],
      resultSchema: outputSchema,
      limits: { maxRounds: 1, maxToolCalls: 1, timeoutMs: 30_000 },
    },
    {
      owner: { kind: 'ingestion', jobId: c.jobId, itemId: c.itemId, stepId: stage },
      deadlineAt: Date.now() + 30_000,
      signal,
      allowedTools: [stage],
      reserve: async (kind) => kind === 'tool' && queue.reserve(c, stage, inputHash),
    },
    [tool],
  );
  const output = await runtime.call(stage, { itemId: c.itemId, inputHash });
  signal.throwIfAborted();
  if (!(await queue.finish(c, stage, output))) throw new Error('Lost lease');
  return output;
}

export async function processItem(queue: StepStore, c: Claim, snapshot: Snapshot) {
  const item = snapshot.items[c.documentIndex];
  const doc = snapshot.documents[c.documentIndex];
  if (
    !doc ||
    !item ||
    item.sourceKey !== c.sourceKey ||
    item.contentHash !== c.contentHash ||
    digest(doc.chunks) !== c.contentHash
  ) {
    await queue.fail(c, 'SOURCE_CHANGED');
    return;
  }
  return withHeartbeat(queue, c, async (signal) => {
    const hash = segmentationHash(c);
    const cached = await queue.findSegments(c, hash);
    if (cached === false) return;
    const segments =
      cached ??
      (await runStep(queue, c, 'segment', hash, signal, segmentsSchema, () =>
        segment(doc.chunks, doc.kind),
      ));
    await runStep(
      queue,
      c,
      'quality',
      digest([strategy, 'quality', hash, segments]),
      signal,
      qualitySchema,
      () => evaluate(doc.chunks, segments),
    );
  });
}
export async function withHeartbeat(
  queue: StepStore,
  c: Claim,
  work: (signal: AbortSignal) => Promise<void>,
) {
  const abort = new AbortController();
  let renewing: Promise<void> | undefined;
  const heartbeat = setInterval(
    () => {
      if (renewing) return;
      renewing = queue
        .renew(c)
        .then((ok) => {
          if (!ok) abort.abort();
        })
        .catch(() => abort.abort())
        .finally(() => {
          renewing = undefined;
        });
    },
    (queue.leaseSeconds * 1000) / 3,
  );
  try {
    await work(abort.signal);
  } catch (error) {
    if (process.env.GARD_INGESTION_DIAGNOSTICS === '1')
      console.error(
        'Ingestion step failed',
        error instanceof Error ? error.name : 'unknown',
        error instanceof Error &&
          'code' in error &&
          typeof error.code === 'string' &&
          /^[A-Z_0-9]+$/.test(error.code)
          ? error.code
          : 'unclassified',
        error instanceof Error
          ? error.stack
              ?.split('\n')
              .filter((line) => line.trim().startsWith('at '))
              .slice(0, 3)
              .map((line) => line.match(/([\w.-]+\.js:\d+:\d+)/u)?.[1])
          : [],
      );
    // An unavailable heartbeat or a killed process leaves the lease to recovery.
    if (!abort.signal.aborted) await queue.fail(c, 'PROCESSING_FAILED');
  } finally {
    clearInterval(heartbeat);
    await renewing;
  }
}

export async function drain(queue: IngestionQueue, snapshot: Snapshot, jobId?: string) {
  let claimed = 0;
  for (;;) {
    const c = await queue.claim(jobId);
    if (!c) break;
    claimed++;
    await processItem(queue, c, snapshot);
  }
  return { claimed, ...(jobId ? await queue.status(jobId) : {}) };
}
