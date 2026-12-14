import { remainingBudget } from './action-journal.js';
import { z } from 'zod';
import type { IngestionQueue } from './queue-store.js';
import { comparisonSchema } from './queue-snapshot.js';

export async function fileReport(queue: IngestionQueue, id: string, env = process.env) {
  const [counts, files, issues, actions] = await Promise.all([
    queue.status(id),
    queue.files(id),
    queue.issues(id),
    queue.actions(id),
  ]);
  const active = files.filter((f) => ['failed', 'needs_review', 'staged'].includes(f.status));
  const start = Math.min(...actions.map((a) => new Date(a.startedAt).getTime()));
  const end = Math.max(
    ...actions.filter((a) => a.finishedAt).map((a) => new Date(a.finishedAt).getTime()),
  );
  const done = active.length;
  const comparisons = files
    .map((f) => z.array(comparisonSchema).parse(f.reports ?? []))
    .filter((xs) => xs.length === 2);
  const price = z.coerce.number().finite().nonnegative().optional();
  const input = price.parse(env.INGESTION_INPUT_PER_MILLION || undefined);
  const output = price.parse(env.INGESTION_OUTPUT_PER_MILLION || undefined);
  const usage = (matches: (operation: string) => boolean) => {
    const models = actions.filter((a) => a.kind === 'model' && matches(a.operation));
    const complete = models.every((a) => a.inputTokens != null && a.outputTokens != null);
    const inputTokens = models.reduce((n, a) => n + (a.inputTokens ?? 0), 0);
    const outputTokens = models.reduce((n, a) => n + (a.outputTokens ?? 0), 0);
    const cost =
      complete && input !== undefined && output !== undefined
        ? (inputTokens * input + outputTokens * output) / 1e6
        : null;
    return { calls: models.length, inputTokens, outputTokens, complete, cost };
  };
  const total = usage(() => true);
  const metrics = {
    processed: done,
    windowMs: end > start ? end - start : null,
    itemsPerMinute: done && end > start ? (60000 * done) / (end - start) : null,
    failedRate: done ? counts.failed / done : null,
    reviewRate: done ? counts.needsReview / done : null,
    retriedRate: done ? active.filter((f) => f.attempts > 1).length / done : null,
    retested: comparisons.length,
    improvedRate: comparisons.length
      ? comparisons.filter(
          ([before, after]) =>
            before!.setHash === after!.setHash &&
            after!.items.every((x) => x.passed) &&
            before!.items.some((x) => !x.passed),
        ).length / comparisons.length
      : null,
    retrievalErrors: actions.filter(
      (a) => ['candidate_search', 'index_checks'].includes(a.operation) && a.result === 'error',
    ).length,
    total,
    humanAnswers: usage((n) => n === 'offline_answers_human'),
    generatedAnswers: usage((n) => n === 'offline_answers_generated'),
    generation: usage((n) => n === 'offline_questions'),
    negativeAudit: usage((n) => n === 'check_missing_evidence'),
    costPerItem: done && total.cost !== null ? total.cost / done : null,
  };
  return { ...counts, files, issues, actions, metrics, budget: remainingBudget(actions, env) };
}
