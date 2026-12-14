import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { RuntimeError, type StructuredModel } from '@gard/agent-runtime';
import {
  lotExtractionSchema,
  lotDocumentSchema,
  lotFeatureSchema,
  lotFingerprint,
  lotStagingIndex,
  lotVectorSchema,
  lotRefSchema,
  lotIdSchema,
  type LotExtraction,
  type LotEmbedding,
} from '@gard/contracts';
import { z } from 'zod';
import { Client, type PoolClient } from 'pg';
import { extractLot, extractionVersion, freshStats, LotReview } from './lot-features.js';
import { checkLotBatch, stageLots } from './lots.js';
import type { localLotStore } from './lot-local.js';
import { openQueue, type Claim, type IngestionQueue } from './queue-store.js';
import { withHeartbeat } from './queue-worker.js';
import { lockLotSource, releaseTarget, stageLotCandidate } from './releases.js';
import { ensurePrivateGraph } from './private-graph.js';
import { digest } from './queue-snapshot.js';
import { ingestionModel } from './model.js';
import { daemonState } from './daemon.js';
import { actionJournal, remainingBudget, type Journal } from './action-journal.js';

const strategy = 'lot-batch-v1';
const key = z.string().regex(/^[a-f0-9]{64}$/);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
type Step = 'lot_extract' | 'lot_embed' | 'lot_stage';
type Backend = Pick<Awaited<ReturnType<typeof localLotStore>>, 'store' | 'refresh' | 'verify'>;
type Entry = ReturnType<typeof checkLotBatch>[number];
type Scope = { connection: string; local: boolean };
const modelName = (env: NodeJS.ProcessEnv) => env.DEEPSEEK_CHAT_MODEL?.trim() || 'deepseek-flash';

// Only a digest is stored in job records. The private cache uses generated
// paths, never paths in a job, an input catalogue or a model response.
function artifactCache(target: URL) {
  const base = fileURLToPath(new URL('../../../.local/', import.meta.url));
  const home = join(base, 'lot-cache', digest([target.hostname, target.port, target.pathname]));
  async function checkHome() {
    for (const dir of [base, join(base, 'lot-cache'), home]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const stat = await lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid cache directory');
    }
  }
  async function store(data: unknown) {
    const hash = digest(data);
    await checkHome();
    const temp = join(home, randomUUID());
    await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await rename(temp, join(home, hash));
    return hash;
  }
  async function get<T>(id: string, schema: z.ZodType<T>) {
    await checkHome();
    const path = join(home, key.parse(id));
    const info = await lstat(path);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw Error('Invalid cache reference');
    const bytes = await readFile(path, 'utf8');
    if (sha256(bytes) !== id) throw Error('Corrupt cached artifact');
    return schema.parse(JSON.parse(bytes));
  }
  return { store, get };
}

// Store a digest instead of the model's verbatim excerpts in the action
// journal. A crash after verification can resume without another model call.
function meteredModel(
  journal: Journal,
  cache: ReturnType<typeof artifactCache>,
  env: NodeJS.ProcessEnv,
): StructuredModel {
  return {
    async generate(name, schema, system, input, active, options) {
      const id = await journal.perform(
        'model',
        name,
        [extractionVersion, modelName(env), system, input],
        key,
        async (meter) => {
          const raw = await ingestionModel(env, meter).generate(
            name,
            schema,
            system,
            input,
            active,
            options,
          );
          return cache.store(raw);
        },
      );
      return cache.get(id, schema);
    },
  };
}

async function lease<T>(queue: IngestionQueue, c: Claim, fn: (db: PoolClient) => Promise<T>) {
  const value = await queue.held(c, fn);
  if (value === false) throw new RuntimeError('CANCELLED');
  return value;
}

function checkpoints(queue: IngestionQueue, c: Claim, cache: ReturnType<typeof artifactCache>) {
  async function begin(stage: Step, input: string) {
    await lease(queue, c, async (db) => {
      if (stage === 'lot_stage' && c.sourceKey.startsWith('lot:')) {
        await lockLotSource(db, { lotId: c.sourceKey.slice(4), recordVersion: input });
      }
      await db.query(
        "INSERT INTO app.ingestion_steps(item_id,attempt,stage,input_hash,status) VALUES ($1,$2,$3,$4,'running')",
        [c.itemId, c.attempt, stage, input],
      );
    });
  }
  async function finish(db: PoolClient, stage: Step, output: unknown) {
    const updated = await db.query(
      "UPDATE app.ingestion_steps SET status='completed',finished_at=clock_timestamp(),output=$4::jsonb WHERE item_id=$1 AND attempt=$2 AND stage=$3 AND status='running'",
      [c.itemId, c.attempt, stage, JSON.stringify(output)],
    );
    if (updated.rowCount !== 1) throw Error('Missing lot step');
  }
  async function artifact<T>(
    stage: 'lot_extract' | 'lot_embed',
    input: string,
    schema: z.ZodType<T>,
    run: () => Promise<T>,
    stats?: ReturnType<typeof freshStats>,
  ) {
    await begin(stage, input);
    const previous = await lease(queue, c, async (db) => {
      const hit = await db.query<{ id: string }>(
        "SELECT output->>'artifact' AS id FROM app.ingestion_steps WHERE stage=$1 AND input_hash=$2 AND status='completed' AND output ? 'artifact' ORDER BY finished_at DESC LIMIT 1",
        [stage, input],
      );
      return hit.rows[0]?.id;
    });
    let value: T | undefined;
    if (previous) {
      try {
        value = await cache.get(previous, schema);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const reused = value !== undefined;
    const data = value ?? schema.parse(await run());
    const artifact = reused ? previous : await cache.store(data);
    await lease(queue, c, (db) => finish(db, stage, { artifact, reused, stats }));
    return data;
  }
  async function end(db: PoolClient, status: 'needs_review' | 'staged') {
    await db.query(
      'UPDATE app.ingestion_items SET status=$2,lease_token=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1',
      [c.itemId, status],
    );
  }
  async function review(reason: string, passage?: number) {
    await lease(queue, c, async (db) => {
      const running = await db.query(
        "SELECT stage FROM app.ingestion_steps WHERE item_id=$1 AND attempt=$2 AND status='running'",
        [c.itemId, c.attempt],
      );
      if (!running.rowCount) throw Error('Missing review step');
      await finish(db, running.rows[0]!.stage, { reason, passage });
      await end(db, 'needs_review');
    });
  }
  return { begin, finish, artifact, end, review };
}

const lotState = Annotation.Root({
  extraction: Annotation<LotExtraction | null>(),
  vector: Annotation<number[] | null>(),
});

async function runItem(
  queue: IngestionQueue,
  claim: Claim,
  entry: Entry,
  backend: Backend,
  embedding: LotEmbedding,
  env: NodeJS.ProcessEnv,
  cache: ReturnType<typeof artifactCache>,
  duplicate?: number,
  revision?: string,
) {
  await withHeartbeat(queue, claim, async (live) => {
    const deadline = z.coerce
      .number()
      .int()
      .min(30000)
      .max(3600000)
      .parse(env.INGESTION_DEADLINE_MS ?? 600000);
    const signal = AbortSignal.any([live, AbortSignal.timeout(deadline)]);
    const step = checkpoints(queue, claim, cache);
    if ('reason' in entry) {
      await step.begin('lot_extract', claim.contentHash);
      await step.review(entry.reason);
      return;
    }
    if (duplicate !== undefined) {
      await step.begin('lot_stage', claim.contentHash);
      await lease(queue, claim, async (db) => {
        await step.finish(db, 'lot_stage', { duplicate });
        await step.end(db, 'staged');
      });
      return;
    }
    const row = entry.data;
    const stats = freshStats();
    const journal = actionJournal(queue, claim, signal, env);
    const model = meteredModel(journal, cache, env);
    const graph = new StateGraph(lotState)
      .addNode('extract', async () => {
        const unknown = row.passages.some((p) => p.kind === 'description');
        const input = digest([
          extractionVersion,
          unknown ? modelName(env) : null,
          row.artistName,
          row.title,
          row.passages,
        ]);
        const extraction = await step.artifact(
          'lot_extract',
          input,
          lotExtractionSchema,
          async () => {
            const result = await extractLot(row, {
              jobId: claim.jobId,
              itemId: claim.itemId,
              signal,
              model,
              modelName: modelName(env),
              stats,
              verify: async (position, run) => {
                const result = await journal.perform(
                  'tool',
                  'validate_lot_evidence',
                  [stats.toolCalls, position, input],
                  z.array(lotFeatureSchema).nullable(),
                  async () => run(),
                  false,
                );
                if (result === null)
                  await journal.note('lot_invalid_evidence', [position, stats.toolCalls]);
                else if (stats.corrections)
                  await journal.note('lot_verified_after_correction', position);
                return result;
              },
            });
            return result;
          },
          stats,
        );
        if (
          extraction.strategy !== extractionVersion ||
          extraction.model !== (unknown ? modelName(env) : null) ||
          extraction.features.some(
            (f) => row.passages[f.passage]?.quote.slice(f.start, f.end) !== f.quote,
          )
        )
          throw Error('Invalid extraction');
        return { extraction };
      })
      .addNode('embed', async ({ extraction }) => {
        const { artwork, embeddingKey } = lotFingerprint(
          { ...row, extraction: extraction! },
          embedding,
          sha256,
        );
        const vector = await step.artifact(
          'lot_embed',
          key.parse(embeddingKey),
          lotVectorSchema,
          async () => {
            const existing = backend.store.cachedVector
              ? await journal.perform(
                  'tool',
                  'cached_lot_vector',
                  embeddingKey,
                  lotVectorSchema.nullable(),
                  () => backend.store.cachedVector!(lotStagingIndex, embeddingKey!, signal),
                  false,
                )
              : null;
            if (existing) return existing;
            return journal.perform(
              'tool',
              'embed_lot',
              embeddingKey,
              lotVectorSchema,
              () => embedding.embed(artwork, signal),
              false,
            );
          },
        );
        if (vector.length !== embedding.dimensions) throw Error('Invalid vector');
        return { vector };
      })
      .addNode('stage', async ({ extraction, vector }) => {
        const version = lotFingerprint(
          { ...row, extraction: extraction! },
          embedding,
          sha256,
        ).recordVersion;
        await step.begin('lot_stage', version);
        // stageLots isolates storage errors per row. Preserve the runtime's
        // control signal so an exhausted quota routes to review, never retry.
        let runtimeFailure: RuntimeError | undefined;
        const capture = (e: unknown): never => {
          if (e instanceof RuntimeError) runtimeFailure = e;
          throw e;
        };
        const [report] = await stageLots(
          [row],
          new Map([[row.sessionId, row.eventId]]),
          {
            get: (index, id, active) =>
              journal
                .perform(
                  'tool',
                  'read_lot_candidate',
                  id,
                  lotDocumentSchema.nullable(),
                  () => backend.store.get(index, id, active),
                  false,
                )
                .catch(capture),
            async put(index, id, doc, active) {
              await journal
                .perform(
                  'tool',
                  'put_lot_candidate',
                  id,
                  z.literal(true),
                  async () => {
                    active.throwIfAborted();
                    await backend.store.put(index, id, doc, active);
                    return true as const;
                  },
                  false,
                )
                .catch(capture);
            },
          },
          signal,
          { ...embedding, embed: async () => vector! },
          new Map([[row.lotId, extraction!]]),
        );
        if (runtimeFailure) throw runtimeFailure;
        if (!report || !('ref' in report) || report.ref.recordVersion !== version)
          throw Error('Candidate write failed');
        await journal.perform(
          'tool',
          'refresh_lot',
          version,
          z.literal(true),
          async () => {
            await backend.refresh(signal);
            return true as const;
          },
          false,
        );
        const doc = await journal.perform(
          'tool',
          'verify_lot',
          report.ref,
          lotDocumentSchema,
          () => backend.verify(report.ref, signal),
          false,
        );
        signal.throwIfAborted();
        if (
          doc.sessionId !== row.sessionId ||
          doc.eventId !== row.eventId ||
          doc.lotId !== row.lotId ||
          doc.recordVersion !== version
        )
          throw Error('Candidate readback mismatch');
        await lease(queue, claim, async (db) => {
          // A concurrent cleanup may hold the source lock until after the
          // item lease or deadline expires. Recheck both before registration.
          await lockLotSource(db, report.ref);
          const stillHeld = await db.query(
            "SELECT 1 FROM app.ingestion_items WHERE id=$1 AND job_id=$2 AND lease_token=$3 AND status='processing' AND lease_until>clock_timestamp()",
            [claim.itemId, claim.jobId, claim.token],
          );
          signal.throwIfAborted();
          if (!stillHeld.rowCount) throw new RuntimeError('CANCELLED');
          const candidate = await stageLotCandidate(db, report.ref, {
            sessionId: doc.sessionId,
            itemCode: doc.itemCode,
          });
          await step.finish(db, 'lot_stage', {
            ref: report.ref,
            releaseId: candidate.id,
            status: report.status,
            revision,
          });
          await step.end(db, 'staged');
        });
        return {};
      })
      .addEdge(START, 'extract')
      .addEdge('extract', 'embed')
      .addEdge('embed', 'stage')
      .addEdge('stage', END)
      .compile({ checkpointer: false });
    try {
      ensurePrivateGraph();
      ensurePrivateGraph(env);
      await graph.invoke({ extraction: null, vector: null }, { signal, recursionLimit: 6 });
    } catch (e) {
      if (e instanceof LotReview) await step.review(e.code, e.passage);
      else if (e instanceof RuntimeError && e.code === 'BUDGET_EXHAUSTED')
        await step.review('budget');
      else throw e;
    }
  });
}

export function lotInventory(
  rows: unknown[],
  parents: ReadonlyMap<string, string>,
  embedding: Pick<LotEmbedding, 'model' | 'dimensions'>,
  env: NodeJS.ProcessEnv,
  revision?: string,
) {
  const batch = checkLotBatch(rows, parents);
  const seen = new Map<string, number>();
  const duplicates = new Map<number, number>();
  const items = batch.map((entry, documentIndex) => {
    const contentHash = digest(rows[documentIndex]);
    let sourceKey = 'row:' + entry.row;
    if ('data' in entry && entry.data) {
      const previous = seen.get(entry.data.lotId);
      if (previous !== undefined) duplicates.set(documentIndex, previous);
      else {
        seen.set(entry.data.lotId, entry.row);
        sourceKey = 'lot:' + entry.data.lotId;
      }
    }
    if (!('data' in entry && entry.data)) {
      const identity = z.object({ lotId: lotIdSchema }).safeParse(rows[documentIndex]);
      if (identity.success) sourceKey = 'review:' + identity.data.lotId + ':' + entry.row;
    }
    return { contentHash, sourceKey, documentIndex };
  });
  const inputHash = digest([
    strategy,
    extractionVersion,
    modelName(env),
    embedding.model,
    embedding.dimensions,
    items,
    revision,
  ]);
  return { batch, duplicates, items, inputHash };
}

async function withDatabase<T>(scope: Scope, fn: (db: Client) => Promise<T>) {
  const target = releaseTarget(scope.connection, scope.local);
  const db = new Client({
    connectionString: target.href,
    connectionTimeoutMillis: 3000,
    statement_timeout: 10000,
  });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

async function report(
  scope: Scope,
  queue: IngestionQueue,
  id: string,
  env: NodeJS.ProcessEnv,
  processed = new Set<string>(),
) {
  const data = await withDatabase(scope, async (db) => {
    const { rows } = await db.query(
      `SELECT i.id,i.document_index,i.status,i.attempts,i.error_code,s.stage,s.output,
        v.id AS release_id,v.source_key,v.status AS release_status,v.revision,
        min(s.started_at) over() AS first_start,max(s.finished_at) over() AS last_finish
        FROM app.ingestion_items i JOIN app.ingestion_jobs j ON i.job_id=j.id
        LEFT JOIN app.ingestion_steps s ON s.item_id=i.id AND s.attempt=i.attempts
        LEFT JOIN app.release_versions v ON v.id=s.output->>'releaseId'
        WHERE i.job_id=$1 AND j.strategy=$2
        ORDER BY i.document_index,s.started_at,
        CASE s.stage WHEN 'lot_extract' THEN 1 WHEN 'lot_embed' THEN 2 ELSE 3 END`,
      [id, strategy],
    );
    if (!rows.length) throw Error('Unknown lot job');
    return rows;
  });
  const results = [];
  const items = new Map<string, typeof data>();
  for (const row of data) {
    if (!items.has(row.id)) items.set(row.id, []);
    items.get(row.id)!.push(row);
  }
  for (const [itemId, steps] of items) {
    const last = steps.at(-1)!;
    const output = last.output ?? {};
    const base = {
      row: last.document_index + 1,
      itemId,
      attempts: last.attempts,
      steps: steps.map((s) => ({
        stage: s.stage,
        reused: s.output?.reused,
        stats: s.output?.stats,
      })),
    };
    if (last.status === 'staged' && output.duplicate) {
      results.push({ ...base, status: 'duplicate', originalRow: output.duplicate });
      continue;
    }
    if (last.status === 'staged') {
      if (!last.release_id) throw Error('Missing release reference');
      results.push({
        ...base,
        status: processed.has(itemId) ? output.status : 'unchanged',
        ref: lotRefSchema.parse(output.ref),
        revision: output.revision,
        release: {
          id: last.release_id,
          sourceKey: last.source_key,
          status: last.release_status,
          revision: last.revision,
        },
      });
    } else
      results.push({
        ...base,
        status: last.status,
        reason: output.reason ?? last.error_code,
        passage: output.passage,
      });
  }
  const actions = await queue.actions(id);
  const counts = await queue.status(id);
  const usage = actions.reduce(
    (sum, a) => ({
      input: sum.input + (a.inputTokens ?? 0),
      output: sum.output + (a.outputTokens ?? 0),
    }),
    { input: 0, output: 0 },
  );
  const price = z.coerce.number().nonnegative().finite().optional();
  const inputPrice = price.parse(env.INGESTION_INPUT_PER_MILLION || undefined);
  const outputPrice = price.parse(env.INGESTION_OUTPUT_PER_MILLION || undefined);
  const usageComplete = actions
    .filter((a) => a.kind === 'model')
    .every((a) => a.inputTokens != null && a.outputTokens != null);
  const totalCost =
    !usageComplete || inputPrice === undefined || outputPrice === undefined
      ? null
      : (inputPrice * usage.input + outputPrice * usage.output) / 1e6;
  const completed = results.filter((row) =>
    ['unchanged', 'staged', 'failed', 'needs_review'].includes(row.status),
  );
  const corrected = new Set(
    actions.filter((a) => a.operation === 'lot_invalid_evidence').map((a) => a.itemId),
  );
  const improved = completed.filter(
    (row) => corrected.has(row.itemId) && ['staged', 'unchanged'].includes(row.status),
  );
  const n = completed.length;
  const windowMs =
    data[0].first_start && data[0].last_finish ? data[0].last_finish - data[0].first_start : 0;
  const metrics = {
    processed: n,
    windowMs,
    itemsPerMinute: n && windowMs > 0 ? (60000 * n) / windowMs : null,
    reviewRate: n ? counts.needsReview / n : null,
    failedRate: n ? counts.failed / n : null,
    retriedRate: n ? completed.filter((row) => row.attempts > 1).length / n : null,
    correctedItems: corrected.size,
    improvedRate: corrected.size ? improved.length / corrected.size : null,
    usageComplete,
    tokensPerItem: n && usageComplete ? (usage.input + usage.output) / n : null,
    costPerItem: n && totalCost !== null ? totalCost / n : null,
  };
  return {
    jobId: id,
    counts,
    budget: remainingBudget(actions, env),
    results,
    actions,
    usage,
    metrics,
    failed: counts.failed + counts.needsReview,
  };
}

export async function lotControl(
  scope: Scope,
  action: 'status' | 'retry' | 'cancel',
  jobId: string,
  itemId?: string,
  env: NodeJS.ProcessEnv = {},
) {
  const queue = openQueue(scope.connection, 60, { allowLocal: scope.local }, strategy);
  try {
    if (action === 'retry' && itemId) await queue.retry(jobId, itemId);
    if (action === 'cancel') await queue.cancel(jobId);
    return await report(scope, queue, jobId, env);
  } finally {
    await queue.close();
  }
}

export async function lotBatch(
  scope: Scope,
  rows: unknown[],
  parents: ReadonlyMap<string, string>,
  backend: Backend,
  embedding: LotEmbedding,
  env: NodeJS.ProcessEnv,
  mode: 'enqueue' | 'stage' | 'resume' | 'revise',
  id?: string,
) {
  const queue = openQueue(scope.connection, 60, { allowLocal: scope.local }, strategy);
  const state = daemonState(scope.connection);
  let revision = mode === 'revise' ? id : undefined;
  if (mode === 'resume') {
    const previous = await withDatabase(scope, (db) =>
      db.query('SELECT request_key FROM app.ingestion_jobs WHERE id=$1 AND strategy=$2', [
        id,
        strategy,
      ]),
    );
    const match = /^lot_revision:([0-9a-f-]{36}):[0-9a-f]{64}$/u.exec(
      previous.rows[0]?.request_key ?? '',
    );
    if (match) revision = z.uuid().parse(match[1]);
  }
  const cache = artifactCache(releaseTarget(scope.connection, scope.local));
  try {
    const { items, inputHash, batch, duplicates } = lotInventory(
      rows,
      parents,
      embedding,
      env,
      revision,
    );
    if (revision) {
      const valid = await withDatabase(scope, async (db) =>
        db.query(
          "SELECT 1 FROM app.ingestion_items i JOIN app.ingestion_jobs j ON j.id=i.job_id WHERE i.id=$1 AND i.status='needs_review' AND (i.source_key=$2 OR (i.source_key LIKE 'review:%' AND 'lot:'||split_part(i.source_key,':',2)=$2)) AND i.content_hash<>$3 AND j.strategy=$4",
          [revision, items[0]?.sourceKey, items[0]?.contentHash, strategy],
        ),
      );
      if (items.length !== 1 || !valid.rowCount)
        throw Error('Expected a correction for the reviewed record');
    }
    if (mode === 'resume') {
      const valid = await withDatabase(scope, (db) =>
        db.query('SELECT 1 FROM app.ingestion_jobs WHERE id=$1 AND input_hash=$2 AND strategy=$3', [
          id,
          inputHash,
          strategy,
        ]),
      );
      if (!valid.rowCount) throw Error('Changed lot batch');
    }
    const jobId = await queue.enqueue(
      { items, inputHash },
      revision ? 'lot_revision:' + revision + ':' + inputHash : inputHash,
    );
    const processed = new Set<string>();
    if (mode !== 'enqueue')
      for (;;) {
        if (await state.paused()) break;
        const c = await queue.claim(jobId);
        if (!c) break;
        const entry = batch[c.documentIndex];
        if (
          !entry ||
          items[c.documentIndex]?.contentHash !== c.contentHash ||
          items[c.documentIndex]?.sourceKey !== c.sourceKey
        ) {
          await queue.fail(c, 'SOURCE_CHANGED');
          continue;
        }
        processed.add(c.itemId);
        await runItem(
          queue,
          c,
          entry,
          backend,
          embedding,
          env,
          cache,
          duplicates.get(c.documentIndex),
          revision,
        );
      }
    return await report(scope, queue, jobId, env, processed);
  } finally {
    await queue.close();
  }
}
