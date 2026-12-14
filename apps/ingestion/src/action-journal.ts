import { RuntimeError, type CallKind, type StructuredModel } from '@gard/agent-runtime';
import { z } from 'zod';
import { digest } from './queue-snapshot.js';
import type { Claim, IngestionQueue } from './queue-store.js';
import { ingestionModel, type Usage } from './model.js';

// JSONB canonicalizes key order. Hash objects independently of insertion order.
function hashOf(value: unknown) {
  return digest(
    JSON.stringify(value, (_, entry) =>
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? Object.fromEntries(
            Object.keys(entry)
              .sort()
              .map((k) => [k, entry[k]]),
          )
        : entry,
    ),
  );
}
type Kind = CallKind | 'event';
export type Journal = {
  perform<T>(
    kind: Kind,
    name: string,
    input: unknown,
    output: z.ZodType<T>,
    call: (meter: (u: Usage) => void) => Promise<T>,
    cache?: boolean,
  ): Promise<T>;
  note(name: string, key: unknown): Promise<void>;
  model: StructuredModel;
};

function actionLimits(env: NodeJS.ProcessEnv) {
  const limit = {
    model: z.coerce
      .number()
      .int()
      .min(1)
      .max(128)
      .parse(env.INGESTION_MODEL_LIMIT ?? 16),
    tool: z.coerce
      .number()
      .int()
      .min(1)
      .max(512)
      .parse(env.INGESTION_TOOL_LIMIT ?? 48),
    event: 256,
  };
  return limit;
}

export function remainingBudget(
  actions: Awaited<ReturnType<IngestionQueue['actions']>>,
  env: NodeJS.ProcessEnv,
) {
  const { model, tool } = actionLimits(env);
  const items = new Map<string, { model: number; tool: number }>();
  for (const a of actions) {
    const left = items.get(a.itemId) ?? { model, tool };
    if (a.kind === 'model') left.model = Math.max(0, left.model - 1);
    if (a.kind === 'tool') left.tool = Math.max(0, left.tool - 1);
    items.set(a.itemId, left);
  }
  return Array.from(items, ([itemId, remaining]) => ({ itemId, remaining }));
}

export function actionJournal(
  queue: IngestionQueue,
  c: Claim,
  signal: AbortSignal,
  env = process.env,
): Journal {
  const limit = actionLimits(env);
  async function perform<T>(
    kind: Kind,
    name: string,
    input: unknown,
    schema: z.ZodType<T>,
    call: (meter: (u: Usage) => void) => Promise<T>,
    cache = true,
  ): Promise<T> {
    signal.throwIfAborted();
    const operation = z
      .string()
      .regex(/^[a-zA-Z0-9_]{1,80}$/)
      .parse(name);
    const hash = hashOf([c.contentHash, kind, operation, input]);
    const reservation = await queue.held(c, async (db) => {
      if (cache) {
        const hit = await db.query(
          `SELECT artifact FROM app.ingestion_actions WHERE item_id=$1 AND input_hash=$2 AND result_code='ok' ORDER BY sequence DESC LIMIT 1`,
          [c.itemId, hash],
        );
        if (hit.rowCount) return { cached: hit.rows[0].artifact as unknown };
      }
      const { rows } = await db.query(
        `INSERT INTO app.ingestion_actions(item_id,sequence,attempt,kind,operation,input_hash)
          SELECT $1,coalesce(max(sequence),0)+1,$2,$3,$4,$5 FROM app.ingestion_actions WHERE item_id=$1
          HAVING count(*) FILTER (WHERE kind=$3)<$6 RETURNING sequence`,
        [c.itemId, c.attempt, kind, operation, hash, limit[kind]],
      );
      if (!rows.length) throw new RuntimeError('BUDGET_EXHAUSTED');
      return { sequence: Number(rows[0].sequence) };
    });
    if (!reservation) throw new RuntimeError('CANCELLED');
    if ('cached' in reservation) {
      const stored = z
        .strictObject({ hash: z.string(), value: z.unknown() })
        .parse(reservation.cached);
      if (stored.hash !== hashOf(stored.value)) throw new Error('Damaged recovery artifact');
      return schema.parse(stored.value);
    }
    let usage: Usage | undefined;
    let result: T | undefined;
    let completed: boolean;
    try {
      signal.throwIfAborted();
      const invoke = async () => {
        if (!(await queue.renew(c))) throw new RuntimeError('CANCELLED');
        return call((u) => {
          usage = u;
        });
      };
      const resource =
        kind === 'model'
          ? 'model'
          : operation === 'embed_lot'
            ? 'embedding'
            : /^(parse_document|reextract_table|ocr_page)$/.test(operation)
              ? 'parse'
              : 'index';
      result = schema.parse(
        kind === 'event'
          ? await invoke()
          : await queue.limited(
              resource,
              Number(env['INGESTION_' + resource.toUpperCase() + '_CONCURRENCY'] ?? 1),
              signal,
              invoke,
            ),
      );
      signal.throwIfAborted();
    } finally {
      completed = await queue.held(c, async (db) => {
        const done = result !== undefined && !signal.aborted;
        const r = await db.query(
          `UPDATE app.ingestion_actions SET result_code=$3,artifact=$4,input_tokens=$5,output_tokens=$6,finished_at=clock_timestamp()
         WHERE item_id=$1 AND sequence=$2 AND attempt=$7 AND finished_at IS NULL`,
          [
            c.itemId,
            reservation.sequence,
            done ? 'ok' : 'error',
            done && cache ? JSON.stringify({ value: result, hash: hashOf(result) }) : null,
            usage?.input ?? null,
            usage?.output ?? null,
            c.attempt,
          ],
        );
        return r.rowCount === 1;
      });
    }
    signal.throwIfAborted();
    if (!completed) throw new RuntimeError('CANCELLED');
    return result;
  }
  return {
    perform,
    async note(name, key) {
      await perform('event', name, key, z.literal(true), async () => true);
    },
    model: {
      generate(name, schema, system, input, active, options) {
        return perform('model', name, [env.DEEPSEEK_CHAT_MODEL, system, input], schema, (meter) =>
          ingestionModel(env, meter).generate(name, schema, system, input, active, options),
        );
      },
    },
  };
}
