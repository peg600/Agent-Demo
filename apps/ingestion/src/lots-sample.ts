import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { type LotDocument, type LotRow } from '@gard/contracts';
import { stageLots } from './lots.js';

const snapshot = z.strictObject({
  checkedOn: z.iso.date(),
  eventId: z.string(),
  source: z.literal('https://www.cguardian.com/auctions/auction-result'),
  lots: z
    .array(
      z.strictObject({
        lotId: z.string(),
        sessionId: z.string(),
        itemCode: z.number(),
        artistName: z.string(),
        title: z.string(),
        sourceUrl: z.string(),
        evidence: z
          .strictObject({
            dedicatee: z.string(),
            provenance: z.string(),
            fish: z.string(),
            negation: z.string(),
            age: z.string(),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(1000),
});

async function load(path: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL('../../../' + path, import.meta.url), 'utf8'));
}

// The committed fixture contains short, already annotated extracts, not a full catalogue.
export async function autumnSample() {
  const { eventId, lots } = snapshot.parse(
    await load('tests/fixtures/guardian-autumn-2026/lots.json'),
  );
  const sessions = z
    .array(z.object({ id: z.string(), category: z.string() }))
    .parse(await load('apps/api/src/db/seeds/guardian-autumn-2026.json'));
  const parents = new Map(
    sessions.filter((s) => s.category === 'painting').map((s) => [s.id, eventId]),
  );
  const rows: LotRow[] = lots.map(({ evidence, ...lot }) => ({
    ...lot,
    eventId,
    passages: evidence
      ? [
          { kind: 'dedicatee', quote: evidence.dedicatee },
          { kind: 'provenance', quote: evidence.provenance },
          { kind: 'depiction', quote: evidence.fish },
          { kind: 'negation', quote: evidence.negation },
          { kind: 'age', quote: evidence.age },
        ]
      : [],
  }));
  return { rows, parents };
}

async function run() {
  if (process.argv.length !== 2) throw new Error('No custom target permitted');
  const { rows, parents } = await autumnSample();
  const entries = new Map<string, LotDocument>();
  const pass = () =>
    stageLots(
      rows,
      parents,
      {
        async get(_index, key) {
          return entries.get(key) ?? null;
        },
        async put(_index, key, doc) {
          entries.set(key, doc);
        },
      },
      new AbortController().signal,
    );
  const first = await pass(),
    second = await pass();
  const failures = first.filter((r) => r.status !== 'staged');
  const unchanged = second.filter((r) => r.status === 'unchanged').length;
  console.log(
    JSON.stringify({
      mode: 'memory',
      rows: rows.length,
      staged: entries.size,
      unchanged,
      failures,
    }),
  );
  if (failures.length || unchanged !== rows.length) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch(() => {
    console.error('拍品样本校验失败。请检查仓库内固定样本与拍场目录。');
    process.exitCode = 1;
  });
}
