import { createHash } from 'node:crypto';
import { sourceManifestSchema } from '@gard/contracts';
import { z } from 'zod';

// I1 migrates exactly the reviewed snapshot from TASK-019. Files, chunk order
// and strategy are pinned so another corpus cannot silently inherit its provenance.
export const snapshotPath = 'knowledge/guardian-2026-12-06.json';
const snapshotSchema = z.strictObject({
  checkedOn: z.literal('2026-12-06'),
  timezone: z.literal('Asia/Shanghai'),
  documents: z
    .array(
      z.strictObject({
        title: z.string().min(1).max(300),
        url: z.url({ protocol: /^https?$/ }),
        kind: z.enum(['guide', 'schedule']),
        chunks: z.array(z.string().regex(/\S/)).min(1),
      }),
    )
    .min(1)
    .max(1000),
});

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function planShadow(manifest: unknown, snapshot: unknown, now: Date) {
  const { sources } = sourceManifestSchema.parse(manifest);
  const { documents } = snapshotSchema.parse(snapshot);
  const anchors = new Map(
    documents.map((doc, index) => [JSON.stringify([doc.url, doc.title]), index]),
  );
  if (anchors.size !== documents.length || sources.length !== documents.length)
    throw new Error('Source inventory mismatch');

  const rows = sources.map((source) => {
    // The fixed snapshot's original URL and title identify a section even for
    // the two stages on the same results page. RAGFlow IDs can change on reindex.
    const anchor = JSON.stringify([source.url, source.title]);
    const index = anchors.get(anchor);
    if (index === undefined) throw new Error('Missing or duplicate snapshot mapping');
    anchors.delete(anchor);
    const doc = documents[index]!;
    const contentHash = digest(doc.chunks);
    const strategyVersion = 'guardian-2026-12-06/general-delimiter-v1';
    const modelVersion = 'Qwen/Qwen3-Embedding-0.6B@Builtin';
    const metadata = {
      source_key: 'guardian:' + digest([doc.kind, doc.url, doc.title]),
      source_ref: snapshotPath + '#/documents/' + index,
      title: source.title,
      url: source.url,
      version: source.version,
      content_hash: contentHash,
      strategy_version: strategyVersion,
      model_version: modelVersion,
      scope: source.scope ?? { kind: 'unknown' as const },
      effective_at: new Date(source.effectiveAt).toISOString(),
      expires_at: new Date(source.expiresAt).toISOString(),
      // Copy the legacy review for comparison only. A shadow version has no
      // publication approval and never becomes the online read target.
      approved: source.approved,
    };
    return {
      ...metadata,
      version_id: digest(metadata),
      embedding_key: digest([contentHash, strategyVersion, modelVersion]),
      dataset_id: source.datasetId,
      document_id: source.documentId,
    };
  });
  const at = now.getTime();
  const report = {
    sources: rows.length,
    chunks: documents.reduce((count, doc) => count + doc.chunks.length, 0),
    distinctUrls: new Set(rows.map((row) => row.url)).size,
    unknownScope: rows.filter((row) => row.scope.kind === 'unknown').length,
    unapproved: rows.filter((row) => !row.approved).length,
    expired: rows.filter((row) => Date.parse(row.expires_at) <= at).length,
    legacyEligible: rows.filter(
      (row) =>
        row.approved && Date.parse(row.effective_at) <= at && at < Date.parse(row.expires_at),
    ).length,
  };
  return { rows, report };
}

export type ShadowRow = ReturnType<typeof planShadow>['rows'][number];
