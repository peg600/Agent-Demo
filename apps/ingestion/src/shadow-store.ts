import { Client } from 'pg';
import type { ShadowRow } from './source-plan.js';

export function isolatedTarget(value: string | undefined) {
  const url = new URL(value ?? '');
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/gard_e2e_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error('Expected an isolated local test database');
  return url;
}

const input = `WITH incoming AS (
  SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(
    source_key text, version_id text, version text, title text, url text, source_ref text,
    content_hash text, strategy_version text, model_version text, scope jsonb, approved boolean,
    effective_at timestamptz, expires_at timestamptz, dataset_id text, document_id text
  )
)`;

export async function applyShadow(rows: ShadowRow[], databaseUrl: string | undefined) {
  const target = isolatedTarget(databaseUrl);
  const client = new Client({
    connectionString: target.href,
    connectionTimeoutMillis: 3000,
    statement_timeout: 10000,
  });
  await client.connect();
  try {
    const db = await client.query<{ name: string }>('SELECT current_database() AS name');
    if (db.rows[0]?.name !== target.pathname.slice(1)) throw new Error('Database mismatch');
    await client.query('BEGIN');
    const params = [JSON.stringify(rows)];
    const sources = await client.query(
      `${input} INSERT INTO app.knowledge_sources (source_key)
       SELECT source_key FROM incoming ORDER BY source_key ON CONFLICT (source_key) DO NOTHING`,
      params,
    );
    const versions = await client.query(
      `${input} INSERT INTO app.knowledge_versions (
         version_id, source_key, version, title, url, source_ref, content_hash, strategy_version,
         model_version, scope, approved, effective_at, expires_at, status
       ) SELECT version_id, source_key, version, title, url, source_ref, content_hash, strategy_version,
         model_version, scope, approved, effective_at, expires_at, 'shadow'
       FROM incoming ORDER BY version_id ON CONFLICT (version_id) DO NOTHING`,
      params,
    );
    const refs = await client.query(
      `${input} INSERT INTO app.knowledge_index_refs (version_id, dataset_id, document_id)
       SELECT version_id, dataset_id, document_id FROM incoming ORDER BY version_id
       ON CONFLICT (version_id, dataset_id, document_id) DO NOTHING`,
      params,
    );
    // Recheck previously inserted rows as well. An immutable record that drifted
    // is a failed comparison; never repair it or move a publication pointer here.
    const compared = await client.query(
      `${input} SELECT i.version_id FROM incoming i
       JOIN app.knowledge_sources s ON s.source_key=i.source_key AND s.current_version_id IS NULL
       JOIN app.knowledge_versions v ON v.version_id=i.version_id AND v.source_key=i.source_key
       JOIN app.knowledge_index_refs x ON x.version_id=i.version_id
         AND x.dataset_id=i.dataset_id AND x.document_id=i.document_id
       WHERE v.status='shadow' AND v.version=i.version AND v.title=i.title
         AND v.url IS NOT DISTINCT FROM i.url AND v.source_ref=i.source_ref
         AND v.content_hash=i.content_hash AND v.strategy_version=i.strategy_version
         AND v.model_version=i.model_version AND v.scope=i.scope AND v.approved=i.approved
         AND v.effective_at=i.effective_at AND v.expires_at=i.expires_at`,
      params,
    );
    if (compared.rowCount !== rows.length) throw new Error('Shadow comparison failed');
    await client.query('COMMIT');
    return {
      insertedSources: sources.rowCount,
      insertedVersions: versions.rowCount,
      insertedRefs: refs.rowCount,
      matched: compared.rowCount,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
