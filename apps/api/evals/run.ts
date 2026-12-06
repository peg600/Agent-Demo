import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRootEnv } from '../src/config.js';
import { loadCases } from './lib/dataset.js';
import { passesGate } from './lib/score.js';

const args = process.argv.slice(2);
const validateOnly = args.includes('--validate');
const caseFilter = args.find((arg) => arg.startsWith('--case='))?.slice('--case='.length);

const datasetPath = fileURLToPath(new URL('../../../evals/cases/core.json', import.meta.url));
const allCases = await loadCases(datasetPath);

if (validateOnly) {
  const byCategory = new Map<string, number>();
  for (const testCase of allCases) {
    byCategory.set(testCase.category, (byCategory.get(testCase.category) ?? 0) + 1);
  }
  console.log(`dataset ok: ${allCases.length} cases`);
  for (const [category, count] of byCategory) console.log(`  ${category}: ${count}`);
  process.exit(0);
}

loadRootEnv();
if (!process.env.DEEPSEEK_API_KEY?.trim()) {
  console.error('eval requires DEEPSEEK_API_KEY; use --validate to lint the dataset only');
  process.exit(2);
}

const selected = caseFilter ? allCases.filter((testCase) => testCase.id === caseFilter) : allCases;
if (!selected.length) {
  console.error(`no case matched ${caseFilter ?? ''}`);
  process.exit(2);
}

const { runCase } = await import('./lib/run-case.js');
const { createStructuredModel, readModelName } = await import('../src/adapters/deepseek.js');
const { createKnowledgeReranker } = await import('../src/adapters/tei-reranker.js');
const { fixtureRetriever } = await import('./lib/fixtures.js');
type CaseReport = Awaited<ReturnType<typeof runCase>>;
const model = createStructuredModel();
const reranker = createKnowledgeReranker();
const modelName = readModelName(process.env);

const results: CaseReport[] = [];
const threshold = Number(process.env.EVAL_MIN_PASS_RATE ?? 0.8);
if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
  console.error('EVAL_MIN_PASS_RATE must be between 0 and 1');
  process.exit(2);
}

for (const testCase of selected) {
  const result = await runCase(
    testCase,
    model,
    fixtureRetriever(testCase.fixtures?.chunks ?? []),
    reranker,
  );
  results.push(result);
  console.log(
    `${result.ok ? 'PASS' : 'FAIL'}  ${result.id}  ${result.status}  ${result.failures.join('; ')}`,
  );
}
const passed = results.filter((result) => result.ok).length;
const passRate = results.length ? passed / results.length : 0;
const gatePassed = passesGate(results, threshold);
const generatedAt = new Date().toISOString();
const summary = {
  total: results.length,
  passed,
  failed: results.length - passed,
  passRate,
  threshold,
  gatePassed,
  criticalFailures: results
    .filter((result) => result.critical && !result.ok)
    .map((result) => result.id),
  byCategory: summarizeByCategory(results),
};
const payload = { generatedAt, model: modelName, summary, cases: results };

const reportsDir = fileURLToPath(new URL('../../../evals/reports/', import.meta.url));
await mkdir(reportsDir, { recursive: true });
const stamp = generatedAt.replace(/[:.]/g, '-');
const json = JSON.stringify(payload, null, 2);
await writeFile(join(reportsDir, `${stamp}.json`), json);
await writeFile(join(reportsDir, 'latest.json'), json);
await writeFile(join(reportsDir, 'latest.md'), renderMarkdown(payload));

console.log(
  `\n${passed}/${results.length} passed (${(passRate * 100).toFixed(1)}%), ` +
    `threshold ${(threshold * 100).toFixed(0)}%`,
);
console.log(`report: ${join(reportsDir, 'latest.md')}`);
if (!gatePassed) process.exitCode = 1;

function summarizeByCategory(items: CaseReport[]) {
  const summary: Record<string, { total: number; passed: number }> = {};
  for (const item of items) {
    const bucket = (summary[item.category] ??= { total: 0, passed: 0 });
    bucket.total += 1;
    if (item.ok) bucket.passed += 1;
  }
  return summary;
}

function renderMarkdown(value: typeof payload) {
  const lines = [
    '# Agent eval report',
    '',
    `- generated: ${value.generatedAt}`,
    `- gate: ${value.summary.gatePassed ? 'PASS' : 'FAIL'} (critical failures: ${value.summary.criticalFailures.join(', ') || 'none'})`,
    `- model: ${value.model}`,
    `- cases: ${value.summary.total}, passed: ${value.summary.passed}, rate: ${(value.summary.passRate * 100).toFixed(1)}%`,
    '',
    '| case | category | status | plan | sources | latency | result |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...value.cases.map(
      (item) =>
        `| ${item.id} | ${item.category} | ${item.status} | ${item.planTypes.join('/')} | ${item.sources} | ${item.latencyMs}ms | ${item.ok ? 'PASS' : `FAIL: ${item.failures.join('; ').replaceAll('|', '\\|')}`} |`,
    ),
    '',
  ];
  return lines.join('\n');
}
