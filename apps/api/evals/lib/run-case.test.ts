import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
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
function scripted(type: 'knowledge' | 'consultation' | 'clarify') {
  const calls: string[] = [];
  const model: StructuredModel = {
    async generate(name, schema, _instructions, input) {
      calls.push(name);
      switch (name) {
        case 'customer_plan_v2':
          return schema.parse({
            tasks: [
              {
                taskId: 'task-1',
                type,
                dependsOn: [],
                question: z.object({ question: z.string() }).parse(input).question,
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
    ['演示佣金为 115%。', 'doc-commission', 'expected rate'],
    ['演示佣金为 15%。', 'doc-other', 'cited documents'],
    ['演示佣金为１５％。', 'doc-commission', null],
  ] as const)(
    'checks the reported fact and its source (%s, %s)',
    async (text, documentId, failure) => {
      const { model, calls } = scripted('knowledge');
      const entry = scenario('knowledge-commission');
      const chunks = entry.fixtures!.chunks!.map((chunk) =>
        chunk.documentId === 'doc-commission' ? { ...chunk, text, documentId } : chunk,
      );
      const report = await runCase(entry, model, fixtureRetriever(chunks));
      expect(calls).toEqual(['customer_plan_v2']);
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
