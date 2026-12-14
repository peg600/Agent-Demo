import { describe, it, expect } from 'vitest';
import { lotDocumentSchema, lotFingerprint, type LotDocument, type LotRow } from '@gard/contracts';
import type { StructuredModel } from '@gard/agent-runtime';
import { createHash } from 'node:crypto';
import { autumnSample } from './lots-sample.js';
import { extractLot, freshStats, inspectLot } from './lot-features.js';
import { stageLots } from './lots.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const opts = {
  jobId: 'example',
  itemId: 'lot',
  signal: new AbortController().signal,
  modelName: 'fixture-v1',
};
const claims = [
  { kind: 'dedicatee', part: 0, value: '孙定国', quote: '上款“定国同志”即孙定国' },
  {
    kind: 'provenance',
    part: 0,
    value: '直接征集自孙定国先生家属',
    quote: '本幅直接征集自孙定国先生家属',
  },
  { kind: 'quantity', part: 0, value: '四尾', quote: '绘游鱼四尾' },
  { kind: 'negation', part: 0, value: '不画一笔水', quote: '不画一笔水' },
  { kind: 'age', part: 0, value: '九十五岁', quote: '九十五岁' },
  { kind: 'theme', part: 0, value: '游鱼题材', quote: '绘游鱼四尾' },
];
const source =
  claims
    .slice(0, -1)
    .map((f) => f.quote)
    .join('。') + '。另见图录号1234。';
const respond = (fn: (input: unknown) => unknown): StructuredModel => ({
  async generate(_name, schema, _instructions, input) {
    return schema.parse(fn(input));
  },
});
const propose = (features = claims) => ({ action: 'extract', features });
async function row(text = source): Promise<LotRow> {
  const { rows } = await autumnSample();
  return { ...rows[0]!, passages: [{ kind: 'description', quote: text }] };
}
describe('catalogue extraction', () => {
  it.each([
    ['画面中并非四尾游鱼，而是三尾。', 'quantity', '四尾', '四尾游鱼'],
    ['画面中无四尾游鱼。', 'quantity', '四尾', '四尾游鱼'],
    ['上款为孙某，非齐白石。', 'dedicatee', '齐白石', '上款为孙某，非齐白石。'],
  ])('rejects cropped negation in %s', async (text, kind, value, quote) => {
    const model = respond(() => propose([{ part: 0, kind, value, quote }]));
    await expect(extractLot(await row(text), { ...opts, model })).rejects.toMatchObject({
      code: 'evidence',
    });
  });
  it('preserves exact original offsets, separates inference from evidence, never changes identity', async () => {
    const data = await row('📜 ' + source);
    const model = respond(() => propose());
    const extraction = await extractLot(data, { ...opts, model });
    expect(extraction.features).toHaveLength(6);
    for (const f of extraction.features) {
      expect(data.passages[f.passage]!.quote.slice(f.start, f.end)).toBe(f.quote);
      expect(f.basis).toBe(f.kind === 'theme' ? 'inference' : 'fact');
    }
    expect(data.creationYear).toBeUndefined();
    expect(data.artistName).toBe('齐白石');
    expect(data.itemCode).toBe(2608);
    const docs: LotDocument[] = [];
    const { parents } = await autumnSample();
    await stageLots(
      [data],
      parents,
      {
        async get() {
          return null;
        },
        async put(_idx, _id, d) {
          docs.push(d);
        },
      },
      opts.signal,
      undefined,
      new Map([[data.lotId, extraction]]),
    );
    const doc = docs[0]!;
    expect(doc.catalogueText).toBe(data.passages[0]!.quote);
    expect(Object.hasOwn(doc, 'theme')).toBe(false);
    doc.extraction!.features[0]!.start++;
    expect(() => lotDocumentSchema.parse(doc)).toThrow();
  });
  it('skips the model on typed input, flags conflicting roles and scopes artifact changes', async () => {
    const { rows } = await autumnSample();
    const known = rows[0]!;
    const model = respond(() => {
      throw Error('unexpected call');
    });
    const v1 = await extractLot(known, { ...opts, model });
    expect(v1.model).toBeNull();
    expect(v1.features.find((f) => f.kind === 'quantity')?.value).toBe('四尾');
    expect(v1.features.find((f) => f.kind === 'dedicatee')?.value).toBe('孙定国');
    const fingerprint = (strategy: string, model: string) =>
      lotFingerprint({ ...known, extraction: { ...v1, strategy } }, { model, dimensions: 2 }, hash);
    const a = fingerprint('one', 'v1'),
      b = fingerprint('two', 'v1'),
      c = fingerprint('two', 'v2');
    expect(a.recordVersion).not.toBe(b.recordVersion);
    expect(a.embeddingKey).toBe(b.embeddingKey);
    expect(b.embeddingKey).not.toBe(c.embeddingKey);
    expect(a.contentHash).toBe(c.contentHash);
    await expect(extractLot(await row('作者：赵某。'), { ...opts, model })).rejects.toMatchObject({
      code: 'conflicting_role',
    });
  });
  it('repairs fabricated evidence once, then fails closed on repetition, cancellation and budget exhaustion', async () => {
    const bad = [{ kind: 'depiction', part: 0, quote: '画一笔水', value: '水' }];
    const stats = freshStats();
    const corrected = respond((input) =>
      Object.hasOwn(input as object, 'feedback') ? propose() : propose(bad),
    );
    const data = await row();
    const result = await extractLot(data, { ...opts, stats, model: corrected });
    expect(result.features).toHaveLength(6);
    expect(stats).toMatchObject({ modelCalls: 2, toolCalls: 2, corrections: 1 });
    const broken = respond(() => propose(bad));
    await expect(extractLot(data, { ...opts, model: broken })).rejects.toMatchObject({
      code: 'evidence',
    });
    await expect(extractLot(data, { ...opts, model: broken, maxCalls: 1 })).rejects.toMatchObject({
      code: 'budget',
    });
    await expect(
      extractLot(data, {
        ...opts,
        model: respond(() => ({ action: 'request_help', features: [] })),
      }),
    ).rejects.toMatchObject({ code: 'ambiguous' });
    await expect(
      extractLot(data, { ...opts, model: broken, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('groups a long unsigned catalogue by sentences and only merges independently validated claims', async () => {
    const text =
      '山居写景。'.repeat(290) +
      '绘游鱼四尾。' +
      '秋色。'.repeat(500) +
      '本幅直接征集自孙定国先生家属。';
    const data = await row(text);
    const plan = inspectLot(data);
    expect(plan.groups.length).toBeGreaterThan(1);
    expect(
      plan.groups
        .flat()
        .map((p) => p.text)
        .join(''),
    ).toBe(text);
    const model = respond((input) => {
      const { parts } = input as { parts: string[] };
      return propose(
        claims
          .slice(1, 3)
          .flatMap((f) =>
            parts.flatMap((t, part) => (t.includes(f.quote) ? [{ ...f, part }] : [])),
          ),
      );
    });
    const extraction = await extractLot(data, { ...opts, model });
    expect(extraction.features.map((f) => f.kind)).toEqual(['quantity', 'provenance']);
    for (const f of extraction.features) expect(text.slice(f.start, f.end)).toBe(f.quote);
  });
});
