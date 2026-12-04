import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { evalCaseSchema, type EvalCase } from './types.js';

export async function loadCases(path: string): Promise<EvalCase[]> {
  const { cases } = z
    .object({ cases: z.array(evalCaseSchema).min(1) })
    .parse(JSON.parse(await readFile(path, 'utf8')));
  const seen = new Set<string>();
  for (const entry of cases) {
    if (seen.has(entry.id)) throw new Error(`dataset: duplicate id "${entry.id}"`);
    seen.add(entry.id);
  }
  return cases;
}
