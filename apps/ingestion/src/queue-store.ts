import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Client, Pool, type PoolClient } from 'pg';
import { releaseTarget, stageDocument } from './releases.js';
import { fileStrategy } from './document-index.js';
import type { SourceManifest } from '@gard/contracts';
import {
  type Snapshot,
  strategy,
  segmentsSchema,
  qualitySchema,
  type Segments,
  type Quality,
} from './queue-snapshot.js';

export type Claim = Snapshot['items'][number] & {
  jobId: string;
  itemId: string;
  token: string;
  attempt: number;
};
export type Stage = 'segment' | 'quality';

const active = `status='processing' AND lease_token=$3 AND lease_until>clock_timestamp()`;
const release = 'lease_token=NULL, lease_until=NULL, updated_at=clock_timestamp()';

export function openQueue(
  connectionString: string | undefined,
  leaseSeconds = 60,
  fileMode?: { allowLocal: boolean },
  lotStrategy?: string,
) {
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 3 || leaseSeconds > 3600)
    throw new Error('Invalid lease');
  const url = releaseTarget(connectionString, fileMode?.allowLocal);
  if (lotStrategy !== undefined && !/^lot-[a-zA-Z0-9_.+-]{1,120}$/u.test(lotStrategy))
    throw new Error('Invalid lot strategy');
  const pipeline = lotStrategy ?? (fileMode ? fileStrategy : strategy);
  const pool = new Pool({
    connectionString: url.href,
    max: 4,
    connectionTimeoutMillis: 3000,
    statement_timeout: 10000,
  });
  pool.on('error', () => console.error('离线数据库连接已关闭。'));

  async function tx<T>(operation: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const check = await db.query('SELECT current_database() AS name');
      if (check.rows[0].name !== url.pathname.slice(1)) throw new Error('Invalid database');
      const value = await operation(db);
      await db.query('COMMIT');
      return value;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }

  // Mutations for one claim share the same item lock. Check the database clock
  // after taking the lock, even if the caller waited behind a cancellation.
  function held<T>(claim: Claim, operation: (db: PoolClient) => Promise<T>) {
    return tx(async (db) => {
      const identity = [claim.jobId, claim.itemId];
      await db.query(
        'SELECT id FROM app.ingestion_items WHERE job_id=$1 AND id=$2 FOR UPDATE',
        identity,
      );
      const result = await db.query(
        `SELECT 1 FROM app.ingestion_items WHERE job_id=$1 AND id=$2
        AND ${active} AND attempts=$4`,
        [...identity, claim.token, claim.attempt],
      );
      return result.rowCount === 1 ? operation(db) : false;
    });
  }

  async function enqueue(
    snapshot: Pick<Snapshot, 'items' | 'inputHash'>,
    requestKey = snapshot.inputHash,
    files?: unknown[],
    supersedes?: string,
  ): Promise<string> {
    if (
      Boolean(fileMode && !lotStrategy) !== Boolean(files) ||
      (files && files.length !== snapshot.items.length)
    )
      throw new Error('Wrong pipeline');
    return tx(async (db) => {
      const id = randomUUID();
      const created = await db.query(
        'INSERT INTO app.ingestion_jobs (id,request_key,input_hash,strategy) VALUES ($1,$2,$3,$4) ON CONFLICT (request_key) DO NOTHING',
        [id, requestKey, snapshot.inputHash, pipeline],
      );
      if (!created.rowCount) {
        const existing = await db.query(
          'SELECT id FROM app.ingestion_jobs WHERE request_key=$1 AND input_hash=$2 AND strategy=$3',
          [requestKey, snapshot.inputHash, pipeline],
        );
        if (!existing.rowCount) throw new Error('Idempotency key conflict');
        if (files) {
          const link = await db.query(
            'SELECT 1 FROM app.ingestion_files f JOIN app.ingestion_items i ON i.id=f.item_id WHERE i.job_id=$1 AND f.supersedes IS NOT DISTINCT FROM $2::uuid',
            [existing.rows[0].id, supersedes ?? null],
          );
          if (link.rowCount !== files.length) throw new Error('Revision key conflict');
        }
        return existing.rows[0].id;
      }
      await db.query(
        `INSERT INTO app.ingestion_items(id,job_id,source_key,document_index,content_hash)
        SELECT id,$1,"sourceKey","documentIndex","contentHash" FROM jsonb_to_recordset($2::jsonb)
        AS i(id uuid,"sourceKey" text,"documentIndex" int,"contentHash" text)`,
        [id, JSON.stringify(snapshot.items.map((i) => ({ ...i, id: randomUUID() })))],
      );
      if (files) {
        if (supersedes) {
          const previous = await db.query(
            `SELECT 1 FROM app.ingestion_items i JOIN app.ingestion_jobs j ON j.id=i.job_id
            WHERE i.id=$1 AND i.status='needs_review' AND i.source_key=$2 AND i.content_hash<>$3 AND j.strategy=$4 FOR UPDATE OF i`,
            [supersedes, snapshot.items[0]?.sourceKey, snapshot.items[0]?.contentHash, pipeline],
          );
          if (files.length !== 1 || !previous.rowCount)
            throw new Error('Revision must change the same reviewed source');
        }
        await db.query(
          `INSERT INTO app.ingestion_files(item_id,input,supersedes)
          SELECT id, $2::jsonb->document_index,$3 FROM app.ingestion_items WHERE job_id=$1`,
          [id, JSON.stringify(files), supersedes ?? null],
        );
      }
      return id;
    });
  }

  async function claim(jobId?: string): Promise<Claim | null> {
    return tx(async (db) => {
      for (;;) {
        const candidate = await db.query(
          `SELECT i.id,i.attempts,i.status FROM app.ingestion_items i
          JOIN app.ingestion_jobs j ON j.id=i.job_id
          WHERE j.cancelled_at IS NULL AND j.strategy=$1 AND ($2::uuid IS NULL OR j.id=$2)
          AND (i.status='queued' OR (i.status='processing' AND i.lease_until<=clock_timestamp()))
          ORDER BY j.created_at,i.document_index LIMIT 1 FOR UPDATE OF i SKIP LOCKED`,
          [pipeline, jobId ?? null],
        );
        const row = candidate.rows[0];
        if (!row) return null;
        if (row.status === 'processing') {
          await db.query(
            `UPDATE app.ingestion_steps SET status='interrupted',finished_at=clock_timestamp()
            WHERE item_id=$1 AND status='running'`,
            [row.id],
          );
          await db.query(
            "UPDATE app.ingestion_actions SET result_code='interrupted',finished_at=clock_timestamp() WHERE item_id=$1 AND finished_at IS NULL",
            [row.id],
          );
          // Three expired leases exhaust one recovery cycle. An explicit retry
          // preserves earlier step records and starts a new cycle.
          if (row.attempts % 3 === 0) {
            await db.query(
              `UPDATE app.ingestion_items SET status='failed',error_code='LEASE_EXHAUSTED',${release} WHERE id=$1`,
              [row.id],
            );
            continue;
          }
        }
        const taken = await db.query<Claim>(
          `UPDATE app.ingestion_items SET status='processing',
          attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+$3*interval '1 second',
          updated_at=clock_timestamp() WHERE id=$1 RETURNING id AS "itemId", job_id AS "jobId",
          lease_token AS token, attempts AS attempt,source_key AS "sourceKey",
          document_index AS "documentIndex",content_hash AS "contentHash"`,
          [row.id, randomUUID(), leaseSeconds],
        );
        return taken.rows[0]!;
      }
    });
  }

  function renew(c: Claim) {
    return held(c, async (db) => {
      await db.query(
        `UPDATE app.ingestion_items SET lease_until=clock_timestamp()+$2*interval '1 second',
        updated_at=clock_timestamp() WHERE id=$1`,
        [c.itemId, leaseSeconds],
      );
      return true;
    });
  }
  function reserve(c: Claim, stage: Stage, inputHash: string) {
    return held(c, async (db) => {
      const result = await db.query(
        `INSERT INTO app.ingestion_steps(item_id,attempt,stage,input_hash,status)
        SELECT $1,$2,$3,$4,'running'
        WHERE ($3::text='segment' OR EXISTS (
          SELECT 1 FROM app.ingestion_steps WHERE item_id=$1 AND stage='segment' AND status='completed'
        )) AND NOT EXISTS (
          SELECT 1 FROM app.ingestion_steps WHERE item_id=$1 AND status='running'
        ) ON CONFLICT DO NOTHING`,
        [c.itemId, c.attempt, stage, inputHash],
      );
      return result.rowCount === 1;
    });
  }
  function findSegments(c: Claim, inputHash: string) {
    return held(c, async (db) => {
      const row = await db.query(
        `SELECT output FROM app.ingestion_steps WHERE item_id=$1 AND stage='segment'
        AND input_hash=$2 AND status='completed' ORDER BY attempt DESC LIMIT 1`,
        [c.itemId, inputHash],
      );
      return row.rowCount ? segmentsSchema.parse(row.rows[0].output) : null;
    });
  }
  function file(c: Claim) {
    return held(c, async (db) => {
      const { rows } = await db.query<{ input: unknown; datasetId: string | null }>(
        'SELECT input,dataset_id AS "datasetId" FROM app.ingestion_files WHERE item_id=$1',
        [c.itemId],
      );
      if (!rows[0]) throw new Error('Missing file input');
      return rows[0];
    });
  }
  async function remember(c: Claim, datasetId: string) {
    const activeLease = await held(c, async (db) => {
      const { rowCount } = await db.query(
        'UPDATE app.ingestion_files SET dataset_id=$2 WHERE item_id=$1 AND (dataset_id IS NULL OR dataset_id=$2)',
        [c.itemId, datasetId],
      );
      return rowCount === 1;
    });
    if (!activeLease) {
      // Cancellation can commit while the dataset POST is in flight. Keep
      // the acknowledged id for cleanup only. Never revive or finish a job.
      await pool.query(
        `UPDATE app.ingestion_files f SET dataset_id=$2
        FROM app.ingestion_items i WHERE i.id=f.item_id AND i.id=$1 AND i.job_id=$3
        AND i.attempts=$4 AND i.status='cancelled' AND f.dataset_id IS NULL
        AND f.release_id IS NULL AND f.disposed_at IS NULL`,
        [c.itemId, datasetId, c.jobId, c.attempt],
      );
    }
    return activeLease;
  }
  function files(jobId: string) {
    return tx(
      async (db) =>
        (
          await db.query(
            `SELECT i.id AS "itemId",i.source_key AS "sourceKey", i.status,i.attempts,f.supersedes,
       (SELECT s.output->'decisions' FROM app.ingestion_steps s WHERE s.item_id=i.id AND s.stage='quality' AND s.attempt=i.attempts AND s.status='completed') AS decisions,
       (SELECT s.output->'reports' FROM app.ingestion_steps s WHERE s.item_id=i.id AND s.stage='quality' AND s.attempt=i.attempts AND s.status='completed') AS reports,
       i.error_code AS "errorCode",f.release_id AS "releaseId", v.status AS "releaseStatus"
       FROM app.ingestion_items i JOIN app.ingestion_files f ON i.id=f.item_id
       LEFT JOIN app.release_versions v ON v.id=f.release_id
       WHERE i.job_id=$1 ORDER BY i.document_index`,
            [jobId],
          )
        ).rows,
    );
  }
  async function disposeCancelled(
    dispose: (itemId: string, datasetId: string) => Promise<void>,
    recover?: (itemId: string) => Promise<string | null>,
  ) {
    await pool.query(`UPDATE app.ingestion_actions a SET artifact=NULL FROM app.ingestion_items i
       WHERE a.item_id=i.id AND a.artifact IS NOT NULL AND
       (i.status IN ('staged','needs_review','cancelled') OR (i.status='failed' AND i.updated_at<clock_timestamp()-interval '7 days'))`);
    const { rows } = await pool.query(
      `SELECT f.item_id,f.dataset_id FROM app.ingestion_files f
      JOIN app.ingestion_items i ON f.item_id=i.id WHERE (i.status='cancelled' OR (i.status='needs_review' AND EXISTS (
        SELECT 1 FROM app.ingestion_files corrected JOIN app.ingestion_items next_item ON next_item.id=corrected.item_id
        WHERE corrected.supersedes=i.id AND next_item.status='staged'
      ))) AND (f.dataset_id IS NOT NULL OR ($1 AND EXISTS (SELECT 1 FROM app.ingestion_actions a
         WHERE a.item_id=i.id AND a.operation='create_empty_dataset' AND a.result_code='ok')))
      AND f.release_id IS NULL AND f.disposed_at IS NULL ORDER BY f.dataset_id NULLS LAST,i.updated_at LIMIT 100`,
      [Boolean(recover)],
    );
    let count = 0;
    for (const row of rows) {
      const datasetId: string | undefined = row.dataset_id ?? (await recover?.(row.item_id));
      if (!datasetId) {
        // Keep the intent visible for a late acknowledgement without starving other cancellations.
        await pool.query(
          "UPDATE app.ingestion_items SET updated_at=clock_timestamp() WHERE id=$1 AND status IN ('cancelled','needs_review')",
          [row.item_id],
        );
        continue;
      }
      const confirmed = await pool.query(
        `UPDATE app.ingestion_files f SET dataset_id=$2 WHERE item_id=$1 AND (dataset_id=$2 OR dataset_id IS NULL)
        AND disposed_at IS NULL AND release_id IS NULL AND NOT EXISTS (SELECT 1 FROM app.ingestion_files WHERE item_id<>$1 AND dataset_id=$2)
        AND NOT EXISTS (SELECT 1 FROM app.release_versions WHERE kind='document' AND ref->>'datasetId'=$2)`,
        [row.item_id, datasetId],
      );
      if (!confirmed.rowCount) continue;
      await dispose(row.item_id, datasetId);
      await pool.query(
        'UPDATE app.ingestion_files SET disposed_at=clock_timestamp() WHERE item_id=$1 AND release_id IS NULL AND dataset_id=$2',
        [row.item_id, datasetId],
      );
      count++;
    }
    return count;
  }
  function finish(
    c: Claim,
    stage: Stage,
    output: Segments | Quality,
    indexed?: { ref: SourceManifest['sources'][number]; metadata: unknown },
  ) {
    const result = stage === 'segment' ? segmentsSchema.parse(output) : qualitySchema.parse(output);
    return held(c, async (db) => {
      const step = await db.query(
        `UPDATE app.ingestion_steps SET status='completed',
        finished_at=clock_timestamp(),output=$4::jsonb
        WHERE item_id=$1 AND attempt=$2 AND stage=$3 AND status='running'`,
        [c.itemId, c.attempt, stage, JSON.stringify(result)],
      );
      if (!step.rowCount) return false;
      if (!Array.isArray(result)) {
        await db.query(
          'UPDATE app.ingestion_actions SET artifact=NULL WHERE item_id=$1 AND artifact IS NOT NULL',
          [c.itemId],
        );
        if (fileMode && !result.issues.length) {
          if (!indexed) throw new Error('Missing document index');
          const record = await stageDocument(db, c.sourceKey, indexed.ref, indexed.metadata);
          const linked = await db.query(
            'UPDATE app.ingestion_files SET release_id=$2 WHERE item_id=$1 AND dataset_id=$3',
            [c.itemId, record.id, indexed.ref.datasetId],
          );
          if (linked.rowCount !== 1) throw new Error('Wrong dataset');
        }
        await db.query(`UPDATE app.ingestion_items SET status=$2,${release} WHERE id=$1`, [
          c.itemId,
          result.issues.length ? 'needs_review' : 'staged',
        ]);
      }
      return true;
    });
  }
  function fail(c: Claim, code: 'SOURCE_CHANGED' | 'PROCESSING_FAILED') {
    return held(c, async (db) => {
      await db.query(
        `UPDATE app.ingestion_steps SET status='failed',finished_at=clock_timestamp()
        WHERE item_id=$1 AND status='running'`,
        [c.itemId],
      );
      await db.query(
        `UPDATE app.ingestion_items SET status='failed',error_code=$2,${release} WHERE id=$1`,
        [c.itemId, code],
      );
      return true;
    });
  }
  function retry(jobId: string, itemId: string) {
    return tx(async (db) => {
      const job = await db.query(
        `SELECT id FROM app.ingestion_jobs WHERE id=$1 AND cancelled_at IS NULL AND strategy=$2 FOR UPDATE`,
        [jobId, pipeline],
      );
      if (!job.rowCount) return false;
      const result = await db.query(
        `UPDATE app.ingestion_items SET status='queued',error_code=NULL,updated_at=clock_timestamp()
        WHERE job_id=$1 AND id=$2 AND status='failed'`,
        [jobId, itemId],
      );
      return result.rowCount === 1;
    });
  }
  function cancel(jobId: string) {
    return tx(async (db) => {
      const job = await db.query(
        'SELECT id FROM app.ingestion_jobs WHERE id=$1 AND cancelled_at IS NULL AND strategy=$2 FOR UPDATE',
        [jobId, pipeline],
      );
      if (!job.rowCount) return false;
      const items = await db.query(
        `UPDATE app.ingestion_items SET status='cancelled',${release}
        WHERE job_id=$1 AND status IN ('queued','processing')`,
        [jobId],
      );
      if (!items.rowCount) return false;
      await db.query(
        `UPDATE app.ingestion_actions a SET result_code='cancelled',finished_at=clock_timestamp() FROM app.ingestion_items i WHERE a.item_id=i.id AND i.job_id=$1 AND a.finished_at IS NULL`,
        [jobId],
      );
      await db.query(
        "UPDATE app.ingestion_actions a SET artifact=NULL FROM app.ingestion_items i WHERE i.id=a.item_id AND i.job_id=$1 AND a.artifact IS NOT NULL AND i.status='cancelled'",
        [jobId],
      );
      await db.query('UPDATE app.ingestion_jobs SET cancelled_at=clock_timestamp() WHERE id=$1', [
        jobId,
      ]);
      await db.query(
        `UPDATE app.ingestion_steps s SET status='cancelled',finished_at=clock_timestamp()
        FROM app.ingestion_items i WHERE i.id=s.item_id AND i.job_id=$1 AND s.status='running'`,
        [jobId],
      );
      return true;
    });
  }
  function status(jobId: string) {
    return tx(async (db) => {
      const result = await db.query(
        `SELECT count(*)::int AS total,
          count(*) FILTER(WHERE status='queued')::int AS queued,
          count(*) FILTER(WHERE status='processing')::int AS processing,
          count(*) FILTER(WHERE status='staged')::int AS staged,
          count(*) FILTER(WHERE status='needs_review')::int AS "needsReview",
          count(*) FILTER(WHERE status='failed')::int AS failed,
          count(*) FILTER(WHERE status='cancelled')::int AS cancelled
        FROM app.ingestion_items WHERE job_id=$1`,
        [jobId],
      );
      const row = result.rows[0];
      if (!row.total) throw new Error('Unknown job');
      const state = row.cancelled
        ? 'cancelled'
        : row.queued || row.processing
          ? 'active'
          : row.failed
            ? row.failed === row.total
              ? 'failed'
              : 'partial'
            : row.needsReview
              ? 'needs_review'
              : 'staged';
      return { jobId, state, ...row };
    });
  }
  function issues(jobId: string) {
    return tx(async (db) => {
      const result = await db.query(
        `SELECT i.id AS "itemId",i.document_index AS "documentIndex",i.attempts,
          i.status,i.error_code AS "errorCode",s.stage,s.output->'issues' AS issues,s.output->'reports' AS reports
        FROM app.ingestion_items i LEFT JOIN app.ingestion_steps s
          ON s.item_id=i.id AND s.attempt=i.attempts AND (s.status='failed' OR s.stage='quality')
        WHERE i.job_id=$1 AND i.status IN ('failed','needs_review') ORDER BY i.document_index`,
        [jobId],
      );
      return result.rows.map((row) => ({
        ...row,
        actions: row.status === 'needs_review' ? ['revise', 'inspect'] : ['retry', 'inspect'],
      }));
    });
  }
  async function actions(jobId: string) {
    return tx(
      async (db) =>
        (
          await db.query(
            `SELECT i.id AS "itemId", f.supersedes,a.sequence,a.attempt,a.started_at AS "startedAt",a.finished_at AS "finishedAt",a.kind,a.operation,a.result_code AS result,
      round(extract(epoch FROM (a.finished_at-a.started_at))*1000)::int AS "durationMs",a.input_tokens AS "inputTokens",a.output_tokens AS "outputTokens"
      FROM app.ingestion_items i JOIN app.ingestion_actions a ON a.item_id=i.id LEFT JOIN app.ingestion_files f ON f.item_id=i.id
      WHERE i.job_id=$1 ORDER BY i.document_index,a.sequence`,
            [jobId],
          )
        ).rows,
    );
  }
  // Use a dedicated connection per active call. Workers never wait on a slot
  // while holding an item lock or consuming the pool used by lease renewals.
  async function limited<T>(
    kind: 'model' | 'index' | 'parse' | 'embedding',
    maximum: number,
    signal: AbortSignal,
    work: () => Promise<T>,
  ) {
    if (!Number.isInteger(maximum) || maximum < 1 || maximum > 32)
      throw new Error('Invalid offline concurrency');
    const db = new Client({
      connectionString: url.href,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
    });
    let disconnected = false;
    db.on('error', () => {
      disconnected = true;
    });
    await db.connect();
    try {
      const resource = { model: 151301, index: 151302, parse: 151303, embedding: 151304 }[kind];
      for (;;) {
        signal.throwIfAborted();
        for (let slot = 0; slot < maximum; slot++) {
          const result = await db.query('SELECT pg_try_advisory_lock($1::int,$2::int) AS held', [
            resource,
            slot,
          ]);
          if (result.rows[0].held) {
            signal.throwIfAborted();
            const value = await work();
            if (disconnected) throw new Error('Lost offline capacity lease');
            return value;
          }
        }
        await delay(100, undefined, { signal });
      }
    } finally {
      await db.end();
    }
  }
  function health() {
    return tx(async (db) => {
      await db.query(`SELECT j.input_hash,i.lease_token,s.output,a.operation FROM app.ingestion_jobs j
        JOIN app.ingestion_items i ON j.id=i.job_id JOIN app.ingestion_steps s ON s.item_id=i.id LEFT JOIN app.ingestion_actions a ON a.item_id=i.id LIMIT 0`);
      return { ready: true };
    });
  }
  return {
    enqueue,
    held,
    limited,
    file,
    files,
    remember,
    disposeCancelled,
    claim,
    renew,
    reserve,
    findSegments,
    finish,
    fail,
    retry,
    cancel,
    status,
    issues,
    actions,
    health,
    leaseSeconds,
    close: () => pool.end(),
  };
}
export type IngestionQueue = ReturnType<typeof openQueue>;
