import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { open, realpath, lstat } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { knowledgeScopeSchema, sourceManifestSchema } from '@gard/contracts';
import { z } from 'zod';
import { digest, segment, segmentsSchema, qualitySchema, evaluate } from './queue-snapshot.js';
import { RuntimeError } from '@gard/agent-runtime';
import { actionJournal } from './action-journal.js';
import { scopeEvidence } from './scope-evidence.js';
import { prepareDocument, ocrOutput } from './document-agent.js';
import { feedback, baseline, type IndexPort } from './feedback.js';
import { inspectDocling, parsedDocument, id, type Candidate } from './ragflow-stage.js';
import {
  fileStrategy,
  indexDocument,
  lookup,
  removeReplaced,
  verifySamples,
} from './document-index.js';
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
    scope: knowledgeScopeSchema.refine((s) => s.kind !== 'unknown'),
    template: z.enum(['rules', 'notice', 'auto', 'mixed']).optional(),
    blankPages: z.array(z.int().min(1).max(100)).max(100).optional(),
    gold: baseline.optional(),
    effectiveAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .refine((i) => Date.parse(i.effectiveAt) < Date.parse(i.expiresAt));

export const batchSchema = z
  .array(input)
  .min(1)
  .max(100)
  .refine((xs) => new Set(xs.map((x) => x.key)).size === xs.length);
function sourceDigest(file: z.infer<typeof input>, bytes: Buffer) {
  return digest([
    fileStrategy,
    process.env.DEEPSEEK_CHAT_MODEL?.trim() || 'deepseek-flash',
    file,
    sha(bytes),
  ]);
}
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
  supersedes?: string,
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
      contentHash: sourceDigest(file, bytes),
    });
  }
  const inputHash = digest([fileStrategy, items]);
  const key = supersedes
    ? 'file_revision:' + z.uuid().parse(supersedes) + ':' + inputHash
    : requestId;
  return queue.enqueue({ items, inputHash }, key, files, supersedes);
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
      'gard-docling:035',
    ],
    signal,
    bytes,
  );
  const doc = inspectDocling(JSON.parse(output));
  if (doc.digest !== sha(bytes)) throw new Error('Input digest mismatch');
  return doc;
}

export async function ocrPage(
  bytes: Buffer,
  page: number,
  layout: 'paragraph' | 'table',
  signal: AbortSignal,
) {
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
      'gard-docling-ocr:035',
      String(z.int().min(1).max(100).parse(page)),
      layout,
    ],
    signal,
    bytes,
  );
  return ocrOutput.parse(JSON.parse(output));
}

const indexed = z.strictObject({
  datasetId: id,
  documentId: id,
  digest: z.string(),
  locations: z
    .array(
      z.strictObject({
        chunkId: id,
        location: z.string(),
        hash: z.string(),
        chapter: z.string().optional(),
      }),
    )
    .min(1)
    .max(100),
});
export async function processFile(queue: IngestionQueue, c: Claim, inbox = defaultInbox) {
  return withHeartbeat(queue, c, async (live) => {
    const deadline =
      Date.now() +
      z.coerce
        .number()
        .int()
        .min(30000)
        .max(3600000)
        .parse(process.env.INGESTION_DEADLINE_MS ?? 600000);
    const signal = AbortSignal.any([live, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
    const file = await queue.file(c);
    if (!file) return;
    const source = input.parse(file.input);
    const bytes = await fileBytes(inbox, source.file, 8 * 1024 * 1024);
    if (c.sourceKey !== 'file:' + source.key || c.contentHash !== sourceDigest(source, bytes)) {
      await queue.fail(c, 'SOURCE_CHANGED');
      return;
    }
    const journal = actionJournal(queue, c, signal);
    const host = { journal, claim: c, signal, deadline, decisions: [] };
    const parsed = inspectDocling(
      await journal.perform('tool', 'parse_document', sha(bytes), parsedDocument, async () => {
        const { blocks, format, digest } = await parseFile(bytes, signal);
        return { blocks, format, digest };
      }),
    );
    if (parsed.digest !== sha(bytes) || extname(source.file).toLowerCase() !== '.' + parsed.format)
      throw new Error('Mismatched format');
    let doc = await prepareDocument(
      host,
      parsed,
      (page, layout, active) => ocrPage(bytes, page, layout, active),
      source,
    );
    let candidate: Candidate | undefined;
    let reports: Awaited<ReturnType<typeof feedback>>['reports'] = [];
    const port: IndexPort = {
      async index(current) {
        const input = current.blocks.map((b) => [b.location, digest(b.text)]);
        return journal.perform('tool', 'stage_candidate', input, indexed, async () => {
          const currentFile = await queue.file(c);
          if (!currentFile) throw new Error('Lease lost');
          return indexDocument(
            current,
            c.itemId,
            currentFile.datasetId,
            (id) => queue.remember(c, id),
            signal,
            {
              confirmed: (await queue.actions(c.jobId)).some(
                (a) =>
                  a.itemId === c.itemId &&
                  a.operation === 'create_empty_dataset' &&
                  a.result === 'ok',
              ),
              reserve: () => journal.note('create_empty_dataset', c.itemId),
            },
          );
        });
      },
      async replace(target, removed) {
        await journal.perform(
          'tool',
          'replace_adjacent',
          [target, removed],
          z.literal(true),
          async () => {
            const f = await queue.file(c);
            if (!f || f.datasetId !== target.datasetId) throw new Error('Stale candidate');
            await removeReplaced(c.itemId, target, removed, signal);
            return true as const;
          },
        );
      },
      search(target, query) {
        return journal.perform(
          'tool',
          'candidate_search',
          [target.locations.map((l) => l.hash), query],
          z.array(z.object({ id, text: z.string() })),
          () => lookup(target, query, signal),
        );
      },
    };
    if (!doc.quality.issues.length) {
      try {
        const requiresFeedback =
          source.gold ||
          source.template === 'auto' ||
          source.template === 'mixed' ||
          (await queue.actions(c.jobId)).some((a) => a.itemId === c.itemId && a.kind === 'model');
        if (requiresFeedback && !source.gold?.length) {
          doc.quality.issues.push({ index: 0, chunk: 0, start: 0, end: 0, code: 'no_baseline' });
        } else {
          candidate = await port.index(doc);
          if (requiresFeedback) {
            const result = await feedback(host, doc, candidate, source.gold ?? [], port);
            doc = result.doc;
            candidate = result.candidate;
            reports = result.reports;
            if (result.review)
              doc.quality.issues.push({
                index: 0,
                chunk: 0,
                start: 0,
                end: 0,
                code: result.review,
              });
          }
          if (!doc.quality.issues.length) {
            const target = candidate;
            const parts = doc.blocks.map((block, i) => ({
              id: target.locations[i]!.chunkId,
              content: block.text,
            }));
            await journal.perform(
              'tool',
              'index_checks',
              target,
              z.literal(true),
              async () => {
                await verifySamples(target, parts, signal);
                return true as const;
              },
              false,
            );
          }
        }
      } catch (e) {
        if (!(e instanceof RuntimeError) || e.code !== 'BUDGET_EXHAUSTED') throw e;
        doc.quality.issues.push({ index: 0, chunk: 0, start: 0, end: 0, code: 'budget_exhausted' });
      }
    }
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
    evaluate(blocks, segments);
    const finish: IngestionQueue['finish'] = async (claim, stage, quality) => {
      if (Array.isArray(quality) || quality.issues.length)
        return queue.finish(claim, stage, quality);
      if (!candidate || candidate.digest !== doc.digest) throw new Error('Missing candidate');
      const ref = sourceManifestSchema.parse({
        sources: [
          {
            datasetId: candidate.datasetId,
            documentId: candidate.documentId,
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
      return queue.finish(claim, stage, quality, {
        ref,
        metadata: {
          digest: doc.digest,
          locations: candidate.locations,
          scopeEvidence: scopeEvidence(doc.blocks),
          itemId: c.itemId,
          strategy: fileStrategy,
          reports,
        },
      });
    };
    await journal.note(doc.quality.issues.length ? 'request_review' : 'ready_for_verification', {
      issues: doc.quality.issues.map((i) => i.code),
      reports,
    });
    await runStep(
      { ...queue, finish },
      c,
      'quality',
      digest([fileStrategy, 'quality', hash, segments]),
      signal,
      qualitySchema,
      () => ({ ...doc.quality, decisions: host.decisions, reports }),
      fileStrategy,
    );
  });
}
export async function drainFiles(
  queue: IngestionQueue,
  jobId?: string,
  inbox = defaultInbox,
  paused = async () => false,
) {
  let claimed = 0;
  while (!(await paused())) {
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
