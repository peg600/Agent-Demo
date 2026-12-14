import { Pool, type PoolClient } from 'pg';
import {
  lotRefSchema,
  sourceManifestSchema,
  type LotReference,
  type SourceManifest,
} from '@gard/contracts';
import { z } from 'zod';
import { digest } from './queue-snapshot.js';
import { isolatedTarget } from './shadow-store.js';

export type Release = {
  id: string;
  kind: 'lot' | 'document';
  sourceKey: string;
  revision: number;
  priorId: string | null;
  status: 'verified' | 'approved' | 'published' | 'superseded' | 'withdrawn';
  ref: unknown;
  metadata: unknown;
  catalogueKey: string | null;
  effectiveAt: string;
  expiresAt: string;
};

type Candidate = Omit<Release, 'id' | 'status' | 'revision' | 'priorId'>;
type Head = { revision: number; currentId: string | null };
type Document = SourceManifest['sources'][number];

export function releaseTarget(connectionString: string | undefined, allowLocal = false) {
  const url = URL.parse(connectionString ?? '');
  if (!url) throw new Error('Set a local database URL');
  if (
    allowLocal &&
    ['postgresql:', 'postgres:'].includes(url.protocol) &&
    url.hostname === '127.0.0.1' &&
    url.port === '5433' &&
    url.pathname === '/gard_agent' &&
    !url.search &&
    !url.hash
  )
    return url;
  return isolatedTarget(url.href);
}

const instant = z.iso.datetime({ offset: true });
const asTime = (s: string) => new Date(instant.parse(s)).toISOString();
// Hash what will be approved, independently of PostgreSQL JSONB key ordering.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
function fingerprint(candidate: Candidate, head: Head) {
  return digest(canonical({ ...candidate, revision: head.revision, priorId: head.currentId }));
}

async function lock(db: PoolClient, key: string): Promise<Head> {
  const { rows } = await db.query<Head>(
    'SELECT revision,current_id AS "currentId" FROM app.release_heads WHERE source_key=$1 FOR UPDATE',
    [key],
  );
  if (!rows[0]) throw new Error('Missing source');
  return rows[0];
}

async function read(db: PoolClient, id: string): Promise<Release> {
  const { rows } = await db.query(
    `SELECT id,kind,source_key AS "sourceKey",ref,metadata,status,revision,
    prior_id AS "priorId",catalogue_key AS "catalogueKey",effective_at AS "effectiveAt",
    expires_at AS "expiresAt" FROM app.release_versions WHERE id=$1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error('Unknown release');
  const result: Release = {
    ...row,
    effectiveAt: row.effectiveAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
  const { id: stored, status, revision, priorId, ...candidate } = result;
  if (!status || fingerprint(candidate, { revision, currentId: priorId }) !== stored)
    throw new Error('Approval digest mismatch');
  return result;
}

async function stage(db: PoolClient, c: Candidate): Promise<Release> {
  await db.query('INSERT INTO app.release_heads(source_key) VALUES($1) ON CONFLICT DO NOTHING', [
    c.sourceKey,
  ]);
  const head = await lock(db, c.sourceKey);
  if (head.currentId) {
    const current = await read(db, head.currentId);
    if (fingerprint(c, { revision: current.revision, currentId: current.priorId }) === current.id)
      return current;
  }
  const id = fingerprint(c, head);
  await db.query(
    `INSERT INTO app.release_versions(id,source_key,kind,ref,metadata,revision,prior_id,
    catalogue_key,effective_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING`,
    [
      id,
      c.sourceKey,
      c.kind,
      JSON.stringify(c.ref),
      JSON.stringify(c.metadata),
      head.revision,
      head.currentId,
      c.catalogueKey,
      c.effectiveAt,
      c.expiresAt,
    ],
  );
  return read(db, id);
}

export async function stageDocument(
  db: PoolClient,
  sourceKey: string,
  source: Document,
  metadata: unknown,
) {
  const ref = sourceManifestSchema.parse({ sources: [source] }).sources[0]!;
  if (!ref.approved || !sourceKey.match(/^(?:file|guardian):[a-zA-Z0-9_.-]{1,128}$/u))
    throw new Error('Invalid document identity');
  return stage(db, {
    kind: 'document',
    sourceKey,
    ref,
    metadata,
    catalogueKey: null,
    effectiveAt: asTime(ref.effectiveAt),
    expiresAt: asTime(ref.expiresAt),
  });
}

export function stageLotCandidate(
  db: PoolClient,
  reference: LotReference,
  catalogue?: { sessionId: string; itemCode: number },
  effectiveAt = '1970-01-01T00:00:00Z',
  expiresAt = '9999-12-31T00:00:00Z',
) {
  const ref = lotRefSchema.parse(reference);
  const catalogueKey = catalogue ? `${catalogue.sessionId}:${catalogue.itemCode}` : null;
  return stage(db, {
    kind: 'lot',
    sourceKey: 'lot:' + ref.lotId,
    ref,
    metadata: {},
    catalogueKey,
    effectiveAt: asTime(effectiveAt),
    expiresAt: asTime(expiresAt),
  });
}

// Serialize registration of a durable PUT intent with both cleanup paths.
// A writer commits the intent before contacting ES. An already registered
// writer is protected by its live item lease until the release is committed.
export async function lockLotSource(db: PoolClient, reference: LotReference) {
  const key = 'lot:' + lotRefSchema.parse(reference).lotId;
  await db.query('INSERT INTO app.release_heads(source_key) VALUES($1) ON CONFLICT DO NOTHING', [
    key,
  ]);
  await lock(db, key);
  return key;
}

async function lotWriting(db: PoolClient, reference: unknown) {
  const ref = lotRefSchema.parse(reference);
  const active = await db.query(
    `SELECT 1 FROM app.ingestion_items i JOIN app.ingestion_steps s ON s.item_id=i.id
     WHERE i.source_key=$1 AND s.stage='lot_stage' AND s.input_hash=$2
       AND i.attempts=s.attempt AND i.status='processing'
       AND s.status='running' AND i.lease_until>clock_timestamp() LIMIT 1`,
    ['lot:' + ref.lotId, ref.recordVersion],
  );
  return Boolean(active.rowCount);
}

async function switchHead(db: PoolClient, row: Release) {
  const result = await db.query(
    `UPDATE app.release_heads SET current_id=$1,revision=revision+1
    WHERE source_key=$2 AND revision=$3 AND current_id IS NOT DISTINCT FROM $4`,
    [row.id, row.sourceKey, row.revision, row.priorId],
  );
  if (result.rowCount !== 1) throw new Error('Stale release');
  if (row.priorId) {
    const previous = await db.query(
      `UPDATE app.release_versions SET status='superseded', withdrawn_at=clock_timestamp()
       WHERE id=$1 AND source_key=$2 AND status='published'`,
      [row.priorId, row.sourceKey],
    );
    if (previous.rowCount !== 1) throw new Error('Head mismatch');
  }
  const next = await db.query(
    `UPDATE app.release_versions SET status='published', published_at=clock_timestamp()
    WHERE id=$1 AND status='approved' AND approved_at IS NOT NULL
    AND effective_at<=clock_timestamp() AND expires_at>clock_timestamp()`,
    [row.id],
  );
  if (next.rowCount !== 1) throw new Error('Not approved or outside publication window');
  return read(db, row.id);
}

export function openReleases(connectionString: string | undefined, allowLocal = false) {
  const target = releaseTarget(connectionString, allowLocal);
  const pool = new Pool({
    connectionString: target.href,
    max: 3,
    connectionTimeoutMillis: 3000,
    statement_timeout: 15000,
  });
  pool.on('error', () => console.error('发布库连接已关闭。'));
  async function transaction<T>(fn: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const result = await db.query('SELECT current_database() AS name');
      if (result.rows[0]?.name !== target.pathname.slice(1)) throw new Error('Unexpected database');
      const value = await fn(db);
      await db.query('COMMIT');
      return value;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }

  function stageLot(
    reference: LotReference,
    effectiveAt = '1970-01-01T00:00:00Z',
    expiresAt = '9999-12-31T00:00:00Z',
    catalogue?: { sessionId: string; itemCode: number },
  ) {
    return transaction((db) => stageLotCandidate(db, reference, catalogue, effectiveAt, expiresAt));
  }

  const get = (id: string) => transaction((db) => read(db, id));
  async function locked(db: PoolClient, id: string) {
    const { sourceKey } = await read(db, id);
    const head = await lock(db, sourceKey);
    const row = await read(db, id);
    if (head.currentId !== id && (row.revision !== head.revision || head.currentId !== row.priorId))
      throw new Error('Stale release');
    return row;
  }

  function approve(id: string) {
    return transaction(async (db) => {
      const row = await locked(db, id);
      if (row.status === 'published' || row.status === 'approved') return row;
      if (row.status !== 'verified') throw new Error('Release has not passed verification');
      await db.query(
        `UPDATE app.release_versions SET status='approved',approved_at=clock_timestamp() WHERE id=$1`,
        [id],
      );
      return read(db, id);
    });
  }

  async function publish(id: string, verify: (row: Release) => Promise<void>) {
    const candidate = await get(id);
    if (candidate.status !== 'approved' && candidate.status !== 'published')
      throw new Error('Approval required');
    // No lock is held during the remote probe. A timeout leaves the old head readable.
    await verify(candidate);
    return transaction(async (db) => {
      const row = await locked(db, id);
      if (row.status === 'published') return row;
      return switchHead(db, row);
    });
  }

  function withdraw(id: string) {
    return transaction(async (db) => {
      const { sourceKey } = await read(db, id);
      const head = await lock(db, sourceKey);
      if (head.currentId !== id) return false;
      const changed = await db.query(
        `UPDATE app.release_versions SET status='withdrawn',withdrawn_at=clock_timestamp()
        WHERE id=$1 AND status='published'`,
        [id],
      );
      if (changed.rowCount !== 1) throw new Error('Head mismatch');
      await db.query(
        'UPDATE app.release_heads SET current_id=NULL,revision=revision+1 WHERE source_key=$1',
        [sourceKey],
      );
      return true;
    });
  }

  // Every retired version doubles as a durable cleanup request. A candidate
  // fenced out by a newer revision also cannot be published. Deletion must be
  // idempotent in case the database commit was lost.
  async function cleanup(kind: Release['kind'], remove: (release: Release) => Promise<void>) {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT v.id FROM app.release_versions v JOIN app.release_heads h ON h.source_key=v.source_key
      WHERE v.kind=$1 AND v.cleanup_at IS NULL AND (v.status IN ('superseded','withdrawn')
        OR (v.status IN ('verified','approved') AND v.revision<h.revision))
      ORDER BY v.withdrawn_at,v.created_at LIMIT 100`,
      [kind],
    );
    let count = 0;
    for (const { id } of rows) {
      const done = await transaction(async (db) => {
        const row = await read(db, id);
        const head = await lock(db, row.sourceKey);
        const pending = await db.query(
          `SELECT 1 FROM app.release_versions WHERE id=$1 AND cleanup_at IS NULL AND
            (status IN ('superseded','withdrawn') OR (status IN ('verified','approved') AND revision<$2))`,
          [id, head.revision],
        );
        if (!pending.rowCount || head.currentId === id) return false;
        const shared = await db.query(
          `SELECT 1 FROM app.release_versions WHERE source_key=$1 AND id<>$2 AND
          (status='published' OR (revision=$3 AND status IN ('verified','approved'))) AND ref=$4::jsonb`,
          [row.sourceKey, id, head.revision, JSON.stringify(row.ref)],
        );
        if (!shared.rowCount) {
          if (kind === 'lot' && (await lotWriting(db, row.ref))) return false;
          await remove(row);
        }
        await db.query('UPDATE app.release_versions SET cleanup_at=clock_timestamp() WHERE id=$1', [
          id,
        ]);
        return true;
      });
      if (done) count++;
    }
    return count;
  }

  // A cancelled or timed-out PUT may become visible after a negative GET.
  // Keep these intents replayable. Never enumerate arbitrary ES documents.
  async function cleanupLotOrphans(remove: (ref: LotReference) => Promise<boolean>) {
    const { rows } = await pool.query<{ lotId: string; recordVersion: string }>(
      `SELECT DISTINCT substr(i.source_key,5) AS "lotId",s.input_hash AS "recordVersion"
         FROM app.ingestion_steps s JOIN app.ingestion_items i ON i.id=s.item_id
         JOIN app.ingestion_jobs j ON j.id=i.job_id
         WHERE j.strategy='lot-batch-v1' AND i.source_key ~ '^lot:[1-9][0-9]{0,29}$'
           AND s.stage='lot_stage' AND s.input_hash ~ '^[a-f0-9]{64}$'
           AND (s.status IN ('interrupted','cancelled','failed')
             OR (s.status='running' AND i.lease_until<=clock_timestamp())
             OR (s.status='completed' AND i.status='needs_review' AND s.output ? 'reason'))`,
    );
    let count = 0;
    for (const row of rows) {
      const ref = lotRefSchema.parse(row);
      const removed = await transaction(async (db) => {
        const source = await lockLotSource(db, ref);
        const owned = await db.query(
          `SELECT 1 FROM app.release_versions v JOIN app.release_heads h ON v.source_key=h.source_key
           WHERE v.kind='lot' AND v.source_key=$1 AND v.ref=$2::jsonb
             AND (h.current_id=v.id OR v.status='published' OR v.cleanup_at IS NULL) LIMIT 1`,
          [source, JSON.stringify(ref)],
        );
        if (owned.rowCount || (await lotWriting(db, ref))) return false;
        return remove(ref);
      });
      if (removed) count++;
    }
    return count;
  }

  // Bootstrap reuses the existing approval only for byte-compared snapshot
  // documents. A second invocation never restores a withdrawal or overrides an edit.
  function bootstrap(items: { sourceKey: string; source: Document; metadata: unknown }[]) {
    return transaction(async (db) => {
      let inserted = 0;
      for (const item of [...items].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey))) {
        const current = await db.query('SELECT 1 FROM app.release_heads WHERE source_key=$1', [
          item.sourceKey,
        ]);
        if (current.rowCount) continue;
        const row = await stageDocument(db, item.sourceKey, item.source, item.metadata);
        if (row.revision !== 0 || row.status !== 'verified')
          throw new Error('Concurrent migration');
        await db.query(
          `UPDATE app.release_versions SET status='approved',approved_at=clock_timestamp() WHERE id=$1`,
          [row.id],
        );
        const available = await db.query(
          'SELECT 1 FROM app.release_versions WHERE id=$1 AND effective_at<=clock_timestamp() AND expires_at>clock_timestamp()',
          [row.id],
        );
        if (available.rowCount) await switchHead(db, row);
        inserted++;
      }
      return { inserted, total: items.length };
    });
  }
  function listDocuments() {
    return transaction(
      async (db) =>
        (
          await db.query(`SELECT v.id, v.source_key AS "sourceKey",v.ref->>'title' AS title,
      v.status, v.revision, v.effective_at AS "effectiveAt",v.expires_at AS "expiresAt",
      COALESCE(h.current_id=v.id AND v.status='published' AND v.effective_at<=clock_timestamp()
        AND v.expires_at>clock_timestamp(),false) AS active,
      v.cleanup_at AS "cleanupAt"
      FROM app.release_versions v JOIN app.release_heads h ON v.source_key=h.source_key
      WHERE v.kind='document' ORDER BY v.source_key,v.created_at DESC`)
        ).rows,
    );
  }
  return {
    stageLot,
    approve,
    publish,
    withdraw,
    get,
    cleanup,
    cleanupLotOrphans,
    bootstrap,
    listDocuments,
    close: () => pool.end(),
  };
}

export type Releases = ReturnType<typeof openReleases>;
