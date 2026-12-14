import test from 'node:test';
import assert from 'node:assert/strict';
import report from '../../evals/benchmarks/task035.json' with { type: 'json' };
import cases from '../../evals/benchmarks/customer.json' with { type: 'json' };
import catalogue from '../../apps/api/src/db/seeds/guardian-autumn-2026.json' with { type: 'json' };
import { grade, summary } from './benchmark-metrics.mjs';

test('a matching answer without a supported citation fails and a cross-scope amount never passes', () => {
  const [mixed, scoped] = cases;
  const titles = catalogue
    .filter((s) => s.category === 'painting')
    .map((s) => s.title)
    .join(' ');
  const answer = { content: titles + ' 提货授权书和代理人证件', sources: [] };
  const auction = { plan: { type: 'auction', dependsOn: [], taskId: 'A' } };
  const rule = { plan: { type: 'knowledge', dependsOn: [], taskId: 'B' } };
  assert.equal(grade(mixed, [auction, rule], answer, false).answerOk, false);
  answer.sources.push({ excerpt: '应出具提货授权书和代理人证件。' });
  assert.equal(grade(mixed, [auction, rule], answer, false).answerOk, true);
  const scopedRule = {
    plan: { ...rule.plan, dependsOn: ['A'] },
    result: { data: { coverage: [{ scope: { sessionId: 'wrong' } }] } },
  };
  const cross = grade(
    scoped,
    [auction, scopedRule],
    { content: '资料不足，预计保证金 5000 元。' },
    false,
  );
  assert.equal(cross.edgesCorrect, true);
  assert.equal(cross.contamination, true);
  assert.equal(cross.bound, false);
  assert.equal(cross.unsupported, true);
  assert.equal(cross.answerOk, false);
});
test('ambiguous options are not contaminated results and recovery requires the selected hall', () => {
  const choice = cases[2];
  const hall = catalogue.find((s) => s.title === choice.choose).hall;
  assert.equal(grade(choice, [], { content: choice.choose + ' ' + hall }, false).recovered, false);
  assert.equal(grade(choice, [], { content: choice.choose }, true).recovered, false);
  assert.equal(grade(choice, [], { content: choice.choose + ' ' + hall }, true).recovered, true);
});
test('terminal failures remain in attempt and goal denominators, with missing timing kept separate', () => {
  const counts = {
    models: 1,
    tools: 2,
    inputTokens: 300,
    outputTokens: 15,
    duplicates: 0,
    measuredResponses: 1,
    peakRssMiB: 3,
    cpuMs: 12,
  };
  const totals = summary([
    { ...counts, status: 'completed', answerOk: true, firstMs: 120, elapsedMs: 175, timedOut: 0 },
    { ...counts, status: 'failed', answerOk: false, firstMs: null, elapsedMs: 15000, timedOut: 1 },
  ]);
  assert.equal(totals.completeMs.n, 1);
  assert.equal(totals.completeMs.p95, 175);
  assert.equal(totals.attemptMs.p95, 15000);
  assert.deepEqual(totals.quality.answerOk, { n: 2, yes: 1 });
  assert.deepEqual(totals.quality.supported, { n: 0, yes: 0 });
  assert.equal(totals.timeouts, 1);
  assert.equal(totals.timeoutRate, 0.5);
  assert.equal(totals.estimatedCost, null);
  assert.equal(
    summary([{ ...counts, timedOut: 0 }], { input: 2, output: 3 }).estimatedCost,
    645 / 1e6,
  );
  assert.equal(
    summary([{ ...counts, timedOut: 0, measuredResponses: 0 }], { input: 2, output: 3 })
      .estimatedCost,
    null,
  );
});
test('absence of evidence is not permission, even if the answer prefixes a disclaimer', () => {
  const scoped = cases[1];
  const mark = (content) => grade(scoped, [], { content, sources: [] }, false);
  for (const text of [
    '本场没有保证金要求，您可直接竞买。',
    '无法确认，但可以直接竞买',
    '资料不足，可以免缴。',
    '缺少证据，但保证金 5000',
    '资料不足，约５，０００',
    '暂时无法确认，估计是五万',
    '无法确认，保证金为零',
    '无法确认，参拍前必须缴纳竞买保证金',
    '没有找到相关资料，应该不用交钱',
    '有效资料未能确认，预计壹拾万',
  ]) {
    assert.equal(mark(text).answerOk, false, text);
    assert.equal(mark(text).unsupported, true, text);
  }
  for (const text of [
    '有效资料未能确认该专场适用的规定。',
    '中国嘉德2026年秋季拍卖会，暂无专场资料。请咨询官方。',
    '缺少有效证据，无法确定具体金额。',
  ]) {
    assert.equal(mark(text).answerOk, true, text);
    assert.equal(mark(text).unsupported, false, text);
  }
  assert.equal(mark('没有。').answerOk, false);
});
test('the saved report is reproducible from its ordered samples, including incomplete turns', () => {
  const { runs, order, columns, rounds } = report;
  assert.deepEqual(
    order,
    cases.map(({ id }) => id),
  );
  assert.deepEqual(
    runs.map((r) => r.summary.mode),
    ['legacy', 'single', 'supervisor', 'concurrent', 'recovery'],
  );
  for (const { summary: expected, failures, measurements, overlap } of runs) {
    assert.equal(measurements.length, order.length * rounds);
    const rows = measurements.map((values, i) => {
      assert.equal(values.length, columns.length);
      const failure = failures.find(
        (f) => f.id === order[i % order.length] && f.round === Math.floor(i / order.length),
      );
      return {
        ...Object.fromEntries(columns.map((k, j) => [k, values[j]])),
        status: failure?.status ?? 'completed',
        answerOk: !failure,
      };
    });
    const actual = summary(rows);
    for (const k of [
      'requests',
      'finished',
      'firstMs',
      'completeMs',
      'attemptMs',
      'models',
      'tools',
      'duplicates',
      'duplicateRate',
      'inputTokens',
      'outputTokens',
      'cpuMs',
    ]) {
      assert.deepEqual(actual[k], expected[k], expected.mode + ': ' + k);
    }
    assert.deepEqual(actual.quality.answerOk, expected.quality.answerOk);
    if (overlap != null) assert.ok(overlap > 0 && overlap <= expected.requests);
  }
});
