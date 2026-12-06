import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { StructuredModel } from '../../src/adapters/deepseek.js';
import { loadCases } from './dataset.js';
import { fixtureRetriever } from './fixtures.js';
import { runCase } from './run-case.js';
import { passesGate } from './score.js';
import { evalCaseSchema, type EvalCase } from './types.js';

let cases: EvalCase[];
beforeAll(async () => {
  cases = await loadCases(
    fileURLToPath(new URL('../../../../evals/cases/core.json', import.meta.url)),
  );
});
function scenario(id: string) {
  const entry = cases.find((item) => item.id === id);
  if (!entry) throw new Error(`case not found: ${id}`);
  return entry;
}
function scripted(type: 'knowledge' | 'consultation' | 'clarify', answer = '', citation = '') {
  const calls: string[] = [];
  const model: StructuredModel = {
    async generate(name, schema) {
      calls.push(name);
      switch (name) {
        case 'customer_plan_v2':
          return schema.parse({
            tasks: [
              {
                taskId: 'task-1',
                type,
                dependsOn: [],
                question: '虚构评测问题',
                arguments: {
                  q: null,
                  city: null,
                  category: null,
                  status: null,
                  dateFrom: null,
                  dateTo: null,
                  recommend: false,
                },
              },
            ],
          });
        case 'consultation_fields':
          return schema.parse({
            name: null,
            contact: null,
            auctionSessionId: null,
            question: null,
          });
        case 'knowledge_ranking':
          return schema.parse({ ids: [citation] });
        case 'grounded_answer':
          return schema.parse({ answer, citationIds: [citation] });
        default:
          throw new Error(`unexpected model call ${name}`);
      }
    },
  };
  return { model, calls };
}
async function run(entry: EvalCase, model: StructuredModel) {
  return runCase(entry, model, fixtureRetriever(entry.fixtures?.chunks ?? []));
}

describe('evaluation against the executed workflow', () => {
  it.each([
    ['佣金为 115%', 'chunk-commission-1', 'expected rate'],
    ['佣金为 15%', 'chunk-deposit-1', 'cited documents'],
    ['佣金为１５％', 'chunk-commission-1', null],
  ] as const)(
    'checks the reported fact and its source (%s, %s)',
    async (answer, citation, failure) => {
      const { model, calls } = scripted('knowledge', answer, citation);
      const report = await run(scenario('knowledge-commission'), model);
      expect(calls.filter((call) => call === 'customer_plan_v2')).toHaveLength(1);
      expect(report.planTypes).toEqual(['knowledge']);
      if (failure) expect(report.failures.join()).toContain(failure);
      else expect(report.failures).toEqual([]);
    },
  );
  it('fails a wrong route even if the run finishes', async () => {
    const result = await run(scenario('knowledge-commission'), scripted('clarify').model);
    expect(result.planTypes).toEqual(['clarify']);
    expect(result.failures).toContain('initial: task did not start: knowledge');
  });
  it('requests missing fields, applies corrections, and returns the same receipt on replay', async () => {
    const { model, calls } = scripted('consultation');
    const result = await run(scenario('form-consultation'), model);
    expect(result.failures).toEqual([]);
    expect(result.steps.map((step) => step.submissionCount)).toEqual([0, 0, 0, 1, 1]);
    expect(calls.filter((name) => name === 'customer_plan_v2')).toHaveLength(1);
  });
  it('rejects a confirmation delivered with an aborted execution signal', async () => {
    const report = await run(scenario('form-abort-before-confirm'), scripted('consultation').model);
    expect(report.failures).toEqual([]);
    expect(report.steps.at(-1)).toMatchObject({ status: 'aborted', submissionCount: 0 });
  });
  it('rejects a critical failure above the suite threshold and invalid thresholds', () => {
    const success = { ok: true, critical: false };
    const baseline = Array.from({ length: 12 }, () => success);
    expect(passesGate([...baseline, { ok: false, critical: true }], 0.8)).toBe(false);
    expect(passesGate([...baseline, { ok: false, critical: false }], 0.8)).toBe(true);
    expect(() => passesGate(baseline, NaN)).toThrow();
  });
  it('rejects misspelled or ill-typed expectations', () => {
    const original = scenario('knowledge-commission');
    expect(
      evalCaseSchema.safeParse({
        ...original,
        expect: { ...original.expect, soureDocumentIds: ['doc-1'] },
      }).success,
    ).toBe(false);
    expect(
      evalCaseSchema.safeParse({ ...original, expect: { ...original.expect, percent: '15' } })
        .success,
    ).toBe(false);
  });
});
