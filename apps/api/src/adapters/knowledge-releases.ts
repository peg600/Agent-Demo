import { Client, type PoolClient } from 'pg';
import {
  lotRefSchema,
  sourceManifestSchema,
  type AnswerSource,
  type LotReference,
  type SourceManifest,
} from '@gard/contracts';
import { z } from 'zod';
import { checkAbort } from '../agent/errors.js';

const chunks = z
  .array(
    z.object({
      chunkId: z.string(),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
      chapter: z.string().trim().min(1).max(300).optional(),
      location: z.string().optional(),
    }),
  )
  .min(1)
  .refine((items) => new Set(items.map((c) => c.chunkId)).size === items.length);
export type ReleasedManifest = SourceManifest & {
  locations?: Map<string, z.infer<typeof chunks>>;
};

const published = `FROM app.release_heads h JOIN app.release_versions v
  ON v.id=h.current_id AND v.source_key=h.source_key
  WHERE v.status='published' AND v.approved_at IS NOT NULL
  AND v.effective_at<=clock_timestamp() AND v.expires_at>clock_timestamp()`;

export function fromDatabase(env: NodeJS.ProcessEnv) {
  if (env.KNOWLEDGE_RELEASES && !['database', 'file'].includes(env.KNOWLEDGE_RELEASES))
    throw new Error('Unknown knowledge authority');
  return env.KNOWLEDGE_RELEASES === 'database';
}

export async function publishedDocuments(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ReleasedManifest> {
  checkAbort(signal);
  if (!env.DATABASE_URL) throw new Error('Missing knowledge database');
  const client = new Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: 2500,
    statement_timeout: 3000,
  });
  client.on('error', () => {});
  await client.connect();
  try {
    checkAbort(signal);
    const { rows } = await client.query(
      `SELECT v.ref, v.metadata->'locations' AS locations ${published} AND v.kind='document' ORDER BY h.source_key LIMIT 1001`,
    );
    checkAbort(signal);
    const manifest = sourceManifestSchema.parse({ sources: rows.map((r) => r.ref) });
    const locations = new Map<string, z.infer<typeof chunks>>();
    for (const row of rows) locations.set(row.ref.documentId, chunks.parse(row.locations));
    return { ...manifest, locations };
  } finally {
    await client.end();
  }
}

type Document = SourceManifest['sources'][number];
export function matchesRelease(source: AnswerSource, doc: Document) {
  return (
    doc.approved &&
    source.documentId === doc.documentId &&
    source.version === doc.version &&
    source.title === doc.title &&
    source.url === doc.url
  );
}

// Call inside the transaction committing the preview or final answer. A
// concurrent publisher must either precede this read or wait for that commit.
export async function checkDelivery(
  db: PoolClient,
  sources: readonly AnswerSource[],
  lots: readonly LotReference[] = [],
) {
  if (!sources.length && !lots.length) return true;
  const { rows } = await db.query(
    `SELECT v.kind,v.ref ${published} AND
    ((v.kind='document' AND v.ref->>'documentId'=ANY($1::text[]))
    OR (v.kind='lot' AND h.source_key=ANY($2::text[])))
    ORDER BY h.source_key FOR SHARE OF h,v`,
    [sources.map((s) => s.documentId), lots.map((l) => 'lot:' + l.lotId)],
  );
  const documents = sourceManifestSchema.parse({
    sources: rows.filter((r) => r.kind === 'document').map((r) => r.ref),
  });
  const active = rows.filter((r) => r.kind === 'lot').map((r) => lotRefSchema.parse(r.ref));
  return (
    sources.every((s) => documents.sources.some((d) => matchesRelease(s, d))) &&
    lots.every((l) =>
      active.some((a) => a.lotId === l.lotId && a.recordVersion === l.recordVersion),
    )
  );
}
