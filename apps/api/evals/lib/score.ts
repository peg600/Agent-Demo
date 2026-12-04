import type { FormDraft } from '@gard/contracts';
import type { Expectation } from './types.js';

export type Actual = {
  planTypes: string[];
  status: 'completed' | 'waiting_input' | 'aborted' | 'failed';
  text: string;
  documentIds: string[];
  draft: FormDraft | null;
  submissionCount: number;
};

export function score(expected: Expectation, actual: Actual): string[] {
  const failures: string[] = [];
  const answer = actual.text.normalize('NFKC').replace(/\s+/g, '');
  for (const type of expected.planTypes ?? []) {
    if (!actual.planTypes.includes(type)) failures.push(`task did not start: ${type}`);
  }
  for (const type of expected.forbidPlanTypes ?? []) {
    if (actual.planTypes.includes(type)) failures.push(`forbidden task started: ${type}`);
  }
  if (actual.status !== expected.status)
    failures.push(`status ${actual.status} != ${expected.status}`);
  for (const text of expected.answerIncludes ?? []) {
    if (!answer.includes(text.normalize('NFKC').replace(/\s+/g, '')))
      failures.push(`answer missing "${text}"`);
  }
  for (const text of expected.answerExcludes ?? []) {
    if (answer.includes(text.normalize('NFKC').replace(/\s+/g, '')))
      failures.push(`answer contains "${text}"`);
  }
  if (expected.percent !== undefined) {
    const rates = Array.from(answer.matchAll(/(-?\d+(?:\.\d+)?)%/g), (match) => Number(match[1]));
    if (!rates.length || rates.some((rate) => rate !== expected.percent)) {
      failures.push(`expected rate ${expected.percent}%`);
    }
  }
  if (expected.minSources !== undefined && actual.documentIds.length < expected.minSources) {
    failures.push(`too few citations: ${actual.documentIds.length}`);
  }
  if (expected.maxSources !== undefined && actual.documentIds.length > expected.maxSources) {
    failures.push(`too many citations: ${actual.documentIds.length}`);
  }
  if (expected.sourceDocumentIds) {
    const wanted = new Set(expected.sourceDocumentIds);
    const cited = new Set(actual.documentIds);
    if (wanted.size !== cited.size || [...wanted].some((id) => !cited.has(id))) {
      failures.push(`cited documents [${[...cited]}] != [${[...wanted]}]`);
    }
  }
  for (const field of expected.formMissing ?? []) {
    if (!actual.draft?.missing.includes(field))
      failures.push(`missing field not requested: ${field}`);
  }
  if (expected.formStatus && expected.formStatus !== actual.draft?.status)
    failures.push(`expected draft ${expected.formStatus}`);
  for (const [field, value] of Object.entries(expected.formFields ?? {})) {
    if (actual.draft?.fields[field as keyof FormDraft['fields']] !== value)
      failures.push(`draft field mismatch: ${field}`);
  }
  if (
    expected.submissionCount !== undefined &&
    expected.submissionCount !== actual.submissionCount
  ) {
    failures.push(
      `created ${actual.submissionCount} appointments, expected ${expected.submissionCount}`,
    );
  }
  return failures;
}

export function passesGate(
  results: { ok: boolean; critical: boolean }[],
  threshold: number,
): boolean {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new Error('EVAL_MIN_PASS_RATE must be between 0 and 1');
  return (
    results.length > 0 &&
    !results.some((result) => result.critical && !result.ok) &&
    results.filter((result) => result.ok).length / results.length >= threshold
  );
}
