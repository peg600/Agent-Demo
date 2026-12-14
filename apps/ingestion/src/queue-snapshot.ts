import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { snapshotPath } from './source-plan.js';

export const strategy = 'guardian-clause-locations-v1';
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
const snapshot = z.strictObject({
  checkedOn: z.literal('2026-12-06'),
  timezone: z.literal('Asia/Shanghai'),
  documents: z
    .array(
      z.strictObject({
        title: z.string().min(1).max(300),
        url: z.url({ protocol: /^https?$/ }),
        kind: z.enum(['guide', 'schedule']),
        // Blank and damaged passages belong in the review report.
        chunks: z.array(z.string().max(100_000)).min(1).max(1000),
      }),
    )
    .min(1)
    .max(1000),
});

export function inventory(value: unknown) {
  const { documents } = snapshot.parse(value);
  const items = documents.map(({ kind, url, title, chunks }, documentIndex) => ({
    documentIndex,
    sourceKey: 'guardian:' + digest([kind, url, title]),
    contentHash: digest(chunks),
  }));
  if (new Set(items.map((i) => i.sourceKey)).size !== items.length)
    throw new Error('Duplicate source');
  return { inputHash: digest([strategy, items]), items, documents };
}
export type Snapshot = ReturnType<typeof inventory>;

// Fixed, checked-in input only. A queue row is never interpreted as a path.
export async function readSnapshot() {
  const content = await readFile(new URL('../../../' + snapshotPath, import.meta.url));
  if (content.length > 1_000_000) throw new Error('Snapshot too large');
  return inventory(JSON.parse(content.toString('utf8')));
}

const offset = z.int().nonnegative();
export const segmentsSchema = z
  .array(
    z.strictObject({
      chunk: offset,
      start: offset,
      end: offset,
      hash: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .min(1)
  .max(5000);
export type Segments = z.infer<typeof segmentsSchema>;
const issueCode = z.enum([
  'empty',
  'damaged',
  'duplicate',
  'oversize',
  'scope_conflict',
  'no_improvement',
  'unresolved_reference',
  'needs_classification',
  'unsafe_instruction',
  'budget_exhausted',
  'retrieval_regression',
  'unsupported_evidence',
  'no_baseline',
  'ambiguous_layout',
  'model_help',
  'missing_header',
]);
const evaluationCounts = z.strictObject({
  total: offset,
  answerable: offset,
  hits: offset,
  wrongCitations: offset,
  unsupported: offset,
  passed: offset,
});
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
export const comparisonSchema = z.strictObject({
  human: evaluationCounts,
  generated: evaluationCounts,
  setHash: hash,
  target: hash,
  items: z
    .array(
      z.strictObject({
        origin: z.enum(['human', 'generated']),
        kind: z.enum(['paraphrase', 'exception', 'cross_reference', 'negation', 'unanswerable']),
        queryHash: hash,
        answerHash: hash,
        locations: z
          .array(z.strictObject({ location: z.string().max(512), start: offset, end: offset }))
          .max(3),
        passed: z.boolean(),
        reason: z.enum([
          'passed',
          'retrieval_gap',
          'wrong_citation',
          'unsupported',
          'answer_mismatch',
        ]),
      }),
    )
    .max(100),
});
export type Comparison = z.infer<typeof comparisonSchema>;
const actionName = z.string().regex(/^[a-z0-9_]{1,80}$/u);
export const qualitySchema = z.strictObject({
  decisions: z
    .array(
      z.strictObject({
        version: z.string().max(60),
        allowed: z.array(actionName).max(8),
        selected: actionName,
        result: actionName,
        locations: z.array(z.string().max(512)).max(3),
      }),
    )
    .max(130)
    .optional(),
  reports: z.array(comparisonSchema).max(3).optional(),
  clauses: z.int().positive(),
  issues: z
    .array(
      z.strictObject({ index: offset, chunk: offset, start: offset, end: offset, code: issueCode }),
    )
    .max(5000),
});
export type Quality = z.infer<typeof qualitySchema>;

// Offsets use UTF-16 units, end-exclusive, in the original JSON chunk.
// Keep long sentences intact for manual review instead of cutting a condition.
export function segment(chunks: string[], kind: 'guide' | 'schedule' = 'guide'): Segments {
  const result: Segments = [];
  for (const [chunk, text] of chunks.entries()) {
    let start = 0;
    const emit = (end: number) => {
      if (result.length >= 5000) throw new Error('Too many clauses');
      result.push({ chunk, start, end, hash: digest(text.slice(start, end)) });
      start = end;
    };
    // Each schedule entry has its own session name, time and venue. Splitting
    // it into sentences would detach repeated boilerplate from its subject.
    if (kind === 'guide') {
      for (const match of text.matchAll(/[。！？]+[”」』）]?(?:\r?\n)*|(?:\r?\n)+/gu))
        emit(match.index + match[0].length);
    }
    if (start < text.length || !text.length) emit(text.length);
  }
  return result;
}

export function evaluate(chunks: string[], segments: Segments): Quality {
  const issues: Quality['issues'] = [];
  const seen = new Set<string>();
  let index = 0;
  for (const [chunk, text] of chunks.entries()) {
    let offset = 0;
    do {
      const part = segments[index];
      if (
        !part ||
        part.chunk !== chunk ||
        part.start !== offset ||
        part.end > text.length ||
        (text.length && part.end <= offset)
      )
        throw new Error('Broken clause location');
      const original = text.slice(offset, part.end);
      if (part.hash !== digest(original)) throw new Error('Changed clause');
      const normalized = original.replace(/\s+/gu, ' ').trim();
      const location = { index, chunk, start: offset, end: part.end };
      if (!normalized) issues.push({ ...location, code: 'empty' });
      else if (normalized.includes('\uFFFD')) issues.push({ ...location, code: 'damaged' });
      else if (normalized.length > 600) issues.push({ ...location, code: 'oversize' });
      else if (seen.has(normalized)) issues.push({ ...location, code: 'duplicate' });
      seen.add(normalized);
      index++;
      offset = part.end;
    } while (offset < text.length);
  }
  if (index !== segments.length) throw new Error('Orphan clause');
  return { clauses: index, issues };
}
