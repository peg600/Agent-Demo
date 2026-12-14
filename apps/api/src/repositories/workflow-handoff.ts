import type { PoolClient } from 'pg';
import { once } from 'node:events';
import { createLazyPool } from '../db/pool.js';
import { loadRootEnv } from '../config.js';

// All task protocols share a single PostgreSQL database. A process that
// predates versioned plans cannot be trusted to inspect a new plan before
// leasing it. Stop ingress first, then hold this guard throughout rollback.
const key = 'gard:workflow:protocol:v2';

export async function permitVersionedDispatch(client: PoolClient) {
  const {
    rows: [row],
  } = await client.query<{ ok: boolean }>(
    'SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1,0)) AS ok',
    [key],
  );
  return row?.ok === true;
}

export async function holdLegacyWindow(client: PoolClient, ready: () => Promise<void>) {
  const {
    rows: [lock],
  } = await client.query<{ ok: boolean }>(
    'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',
    [key],
  );
  if (!lock?.ok) throw Error('Dispatch is active. Retry after draining the compatible workers.');
  try {
    const pending = await client.query(`SELECT 1 FROM app.workflow_runs r
      WHERE (r.status IN ('running','queued') AND NOT EXISTS (SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id))
        OR EXISTS (SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=r.id AND t.plan ? 'schemaVersion'
          AND (r.status IN ('queued','running','waiting_input')
           OR (r.status='failed' AND t.status='failed')
           OR (r.status='completed' AND t.clarification IS NOT NULL AND (t.clarification->>'expiresAt')::timestamptz>clock_timestamp())))
      LIMIT 1`);
    if (pending.rowCount)
      throw Error('Unfinished or resumable versioned work. Keep a compatible worker online.');
    await ready();
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]);
  }
}

if (import.meta.main) {
  loadRootEnv();
  const db = createLazyPool();
  const client = await db.get().connect();
  try {
    await holdLegacyWindow(client, async () => {
      console.log('Drained. Keep this process alive until legacy workers have stopped.');
      await Promise.race([
        once(process, 'SIGINT'),
        once(process, 'SIGTERM'),
        once(client, 'error').then(() => {
          throw Error('Database guard lost. Stop legacy workers.');
        }),
      ]);
    });
  } finally {
    client.release(true);
    await db.close();
  }
}
