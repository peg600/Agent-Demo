import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { open, realpath, lstat } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { knowledgeScopeSchema, sourceManifestSchema } from '@gard/contracts';
import { z } from 'zod';
import { digest, segment, segmentsSchema, qualitySchema, evaluate } from './queue-snapshot.js';
import { inspectDocling } from './ragflow-stage.js';
import { fileStrategy, indexDocument } from './document-index.js';
import type { Claim, IngestionQueue } from './queue-store.js';
import { runStep, withHeartbeat } from './queue-worker.js';

const defaultInbox = fileURLToPath(new URL('../../../.local/ingestion-inbox/', import.meta.url));
const fileName = z
  .string()
  .regex(/^[\p{Letter}\p{Number}_. -]{1,120}$/u)
  .refine(
    (name) =>
      !name.startsWith('.') &&
      !/[ .]$/u.test(name) &&
      !/^(?:con|nul|prn|aux|com\d|lpt\d)\./iu.test(name),
  );
const input = z
  .strictObject({
    file: fileName.refine((name) => /\.(?:pdf|docx)$/iu.test(name)),
    key: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/u),
    title: z.string().trim().min(1).max(300),
    url: z
      .url({ protocol: /^https:$/u })
      .refine((s) => !new URL(s).username && !new URL(s).password)
      .nullable(),
    scope: knowledgeScopeSchema.refine((s) => s.kind === 'general' || s.kind === 'session'),
    effectiveAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .refine((i) => Date.parse(i.effectiveAt) < Date.parse(i.expiresAt));

export const batchSchema = z
  .array(input)
  .min(1)
  .max(100)
  .refine((xs) => new Set(xs.map((x) => x.key)).size === xs.length);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function fileBytes(inbox: string, name: string, max: number) {
  const dir = await realpath(inbox);
  const path = resolve(dir, fileName.parse(name));
  if ((await lstat(path)).isSymbolicLink() || dirname(await realpath(path)) !== dir)
    throw new Error('Invalid file path');
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > max) throw new Error('Invalid file size');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== stat.size) throw new Error('File changed');
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function enqueueFiles(
  queue: IngestionQueue,
  manifest: string,
  requestId?: string,
  inbox = defaultInbox,
) {
  if (!manifest.endsWith('.json')) throw new Error('Expected JSON manifest');
  const files = batchSchema.parse(
    JSON.parse((await fileBytes(inbox, manifest, 200000)).toString('utf8').replace(/^\uFEFF/u, '')),
  );
  const items = [];
  for (const [documentIndex, file] of files.entries()) {
    const bytes = await fileBytes(inbox, file.file, 8 * 1024 * 1024);
    items.push({
      documentIndex,
      sourceKey: 'file:' + file.key,
      contentHash: digest([fileStrategy, file, sha(bytes)]),
    });
  }
  return queue.enqueue({ items, inputHash: digest([fileStrategy, items]) }, requestId, files);
}

function docker(args: string[], signal: AbortSignal, input?: Buffer) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      'docker',
      args,
      { encoding: 'utf8', windowsHide: true, signal, timeout: 90000, maxBuffer: 12000000 },
      (error, out) => {
        if (error) reject(new Error('Local Docling conversion failed'));
        else resolve(out.trim());
      },
    );
    child.stdin?.on('error', () => reject(new Error('Docling input failed')));
    child.stdin?.end(input);
  });
}
export async function parseFile(bytes: Buffer, signal: AbortSignal) {
  if (
    process.env.DOCKER_HOST ||
    !/^(npipe|unix):\/\//u.test(
      await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], signal),
    )
  )
    throw new Error('Local Docker required');
  const output = await docker(
    [
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--tmpfs',
      '/tmp:size=64m',
      '--memory=1g',
      '--cpus=2',
      '--pids-limit=128',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '-i',
      'gard-docling:031',
    ],
    signal,
    bytes,
  );
  const doc = inspectDocling(JSON.parse(output));
  if (doc.digest !== sha(bytes)) throw new Error('Input digest mismatch');
  return doc;
}

export async function processFile(queue: IngestionQueue, c: Claim, inbox = defaultInbox) {
  return withHeartbeat(queue, c, async (signal) => {
    const file = await queue.file(c);
    if (!file) return;
    const source = input.parse(file.input);
    const bytes = await fileBytes(inbox, source.file, 8 * 1024 * 1024);
    if (
      c.sourceKey !== 'file:' + source.key ||
      c.contentHash !== digest([fileStrategy, source, sha(bytes)])
    ) {
      await queue.fail(c, 'SOURCE_CHANGED');
      return;
    }
    const doc = await parseFile(bytes, signal);
    if (extname(source.file).toLowerCase() !== '.' + doc.format)
      throw new Error('Mismatched format');
    const blocks = doc.blocks.map((b) => b.text);
    const hash = digest([fileStrategy, 'segment', c.contentHash, doc.blocks]);
    const cached = await queue.findSegments(c, hash);
    if (cached === false) return;
    const segments =
      cached ??
      (await runStep(
        queue,
        c,
        'segment',
        hash,
        signal,
        segmentsSchema,
        () => segment(blocks, 'schedule'),
        fileStrategy,
      ));
    // Keep the item lease through index readback. The release row, quality
    // result and staged state commit together, never after cancellation.
    const finish: IngestionQueue['finish'] = async (claim, stage, quality) => {
      if (Array.isArray(quality) || quality.issues.length)
        return queue.finish(claim, stage, quality);
      const indexed = await indexDocument(
        doc,
        c.itemId,
        file.datasetId,
        (id) => queue.remember(c, id),
        signal,
      );
      const ref = sourceManifestSchema.parse({
        sources: [
          {
            datasetId: indexed.datasetId,
            documentId: indexed.documentId,
            title: source.title,
            url: source.url,
            effectiveAt: source.effectiveAt,
            expiresAt: source.expiresAt,
            scope: source.scope,
            approved: true,
            version: c.contentHash,
          },
        ],
      }).sources[0]!;
      const metadata = {
        digest: doc.digest,
        locations: indexed.locations,
        itemId: c.itemId,
        strategy: fileStrategy,
      };
      return queue.finish(claim, stage, quality, { ref, metadata });
    };
    await runStep(
      { ...queue, finish },
      c,
      'quality',
      digest([fileStrategy, 'quality', hash, segments]),
      signal,
      qualitySchema,
      () => evaluate(blocks, segments),
      fileStrategy,
    );
  });
}
export async function drainFiles(queue: IngestionQueue, jobId?: string, inbox = defaultInbox) {
  let claimed = 0;
  for (;;) {
    const c = await queue.claim(jobId);
    if (!c) break;
    claimed++;
    await processFile(queue, c, inbox);
  }
  return {
    claimed,
    ...(jobId ? { ...(await queue.status(jobId)), files: await queue.files(jobId) } : {}),
  };
}
