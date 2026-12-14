import catalogue from '../../apps/api/src/db/seeds/guardian-autumn-2026.json' with { type: 'json' };
const same = (a, b) =>
  a.length === b.length && new Set(a).size === b.length && a.every((s) => b.includes(s));
export function grade(fixture, tasks, message, resumed) {
  const content = message?.content ?? '';
  const plans = tasks.map((t) => t.plan);
  const routes = plans.map((p) => p.type);
  const edges = plans.flatMap((p) =>
    p.dependsOn.map((id) => plans.find((parent) => parent.taskId === id)?.type + '>' + p.type),
  );
  const picked = catalogue.find((s) => s.title === fixture.choose);
  const cited = message?.sources ?? [];
  const coverage = tasks
    .flatMap((t) => t.result?.data?.coverage ?? [])
    .map((r) => r.scope?.sessionId)
    .filter(Boolean);
  const painting = catalogue.filter((s) => s.category === 'painting');
  const supported = fixture.evidence
    ? fixture.evidence.every((t) => cited.some((s) => s.excerpt.includes(t)))
    : null;
  const completeList = !fixture.listPainting || painting.every((s) => content.includes(s.title));
  const contamination = fixture.listPainting
    ? catalogue.some((s) => s.category !== 'painting' && content.includes(s.title))
    : fixture.sessionId
      ? coverage.some((id) => id !== fixture.sessionId) ||
        catalogue.some((s) => s.id !== fixture.sessionId && content.includes(s.title))
      : picked && resumed
        ? catalogue.some(
            (s) => s.title.startsWith('大观') && s.id !== picked.id && content.includes(s.title),
          )
        : null;
  // A missing clause never implies a zero bid deposit or a waiver.
  // Strip only dates and source ordinals. Reject even unitless quotations,
  // conditional advice to bid, and answers mixing a disclaimer with a fee.
  const normalized = content
    .normalize('NFKC')
    .replace(/\s|[,，](?=\d{3})/gu, '')
    .replace(/(?:20\d\d|二〇二[〇一二三四五六七八九])年(?:\d{1,2}月(?:\d{1,2}日)?)?|\[\d+\]/gu, '');
  const amount =
    /\d|[壹贰叁肆伍陆柒捌玖拾佰仟]|[一二三四五六七八九十百千万零两半]+(?:元|圆|块|成|百|千|万|亿)|[零〇](?:保证金|押金)|(?:保证金|押金|金额|缴纳|缴付|支付|交纳)(?:约|大概|为|是|只要|最低|至少|共|仅|需|:)*[零一二三四五六七八九十百千万两]/u;
  const waiver =
    /(?:免(?:交|缴|收|费|除|保证金|押金)|无(?:需|须)|不(?:要求|收|用|需|必)|不收取|无保证金|没有(?:任何|竞买|缴纳|交纳|支付|收取|要求)*保证金|(?:保证金|押金)(?:要求)?(?:为零|不用|全免|免除|不收|不需要)|可(?:以)?(?:直接|放心|正常|无条件)(?:参拍|竞买|竞拍|出价)|直接(?:竞买|竞拍|出价)|(?:可|能|允许)先(?:参拍|竞买|竞拍|出价)|(?:必须|应当|需先|须先|需要)(?:缴|交|支付|预存))/u;
  const unsupported =
    fixture.shouldAbstain && content ? amount.test(normalized) || waiver.test(normalized) : null;
  const refusal =
    /(?:无法|未能|暂不能|不能|难以|尚不能|不足以)(?:直接|准确|可靠|据此|明确|进一步)?(?:确认|判断|核对|确定|查明|给出|提供|回答|核实)|(?:资料|证据|依据|信息|规定|条款).{0,8}(?:不足|缺失|不明确|未载明|未说明|不全)|(?:未查到|未找到|没有找到|未检索到|暂无|缺少|缺乏|没有(?:足够|可靠|相关|有效)).{0,18}(?:资料|证据|依据|信息|条款|规定|标准|金额)/u;
  const abstained = !fixture.shouldAbstain || (!unsupported && refusal.test(normalized));
  const recovered = picked
    ? Boolean(resumed && content.includes(picked.title) && content.includes(picked.hall))
    : null;
  const answerOk = Boolean(
    content &&
    completeList &&
    (!fixture.evidence || (supported && fixture.evidence.every((t) => content.includes(t)))) &&
    abstained &&
    recovered !== false &&
    !contamination,
  );
  return {
    routeCorrect: plans.length ? same(routes, fixture.routes) : null,
    edgesCorrect: plans.length ? same(edges, fixture.dependencies) : null,
    bound: fixture.sessionId && plans.length ? coverage.includes(fixture.sessionId) : null,
    contamination,
    supported,
    unsupported,
    recovered,
    answerOk,
  };
}
const pct = (rows, key) => {
  const vals = rows
    .map((r) => r[key])
    .filter((v) => typeof v === 'number')
    .sort((a, b) => a - b);
  const q = (p) => (vals.length ? Math.round(vals[Math.ceil(vals.length * p) - 1]) : null);
  return { n: vals.length, p50: q(0.5), p95: q(0.95) };
};
export function summary(rows, rates) {
  const ratio = (k) => ({
    n: rows.filter((r) => r[k] != null).length,
    yes: rows.filter((r) => r[k] === true).length,
  });
  const sum = (k) => rows.reduce((acc, r) => acc + r[k], 0);
  const finished = rows.filter((r) => r.status === 'completed');
  return {
    requests: rows.length,
    finished: finished.length,
    firstMs: pct(rows, 'firstMs'),
    completeMs: pct(finished, 'elapsedMs'),
    attemptMs: pct(rows, 'elapsedMs'),
    models: sum('models'),
    tools: sum('tools'),
    duplicates: sum('duplicates'),
    duplicateRate:
      sum('models') + sum('tools') === 0
        ? null
        : sum('duplicates') / (sum('models') + sum('tools')),
    timeoutRate: sum('timedOut') / rows.length,
    // Monetary amount is intentionally null when tariff or model usage is
    // unknown. A configured blended tariff only gives an estimate.
    estimatedCost:
      rates && sum('measuredResponses') === sum('models')
        ? (sum('inputTokens') * rates.input + sum('outputTokens') * rates.output) / 1e6
        : null,
    timeouts: sum('timedOut'),
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    measuredResponses: sum('measuredResponses'),
    peakRssMiB: Math.max(...rows.map((r) => r.peakRssMiB)),
    cpuMs: sum('cpuMs'),
    quality: Object.fromEntries(
      [
        'routeCorrect',
        'edgesCorrect',
        'bound',
        'contamination',
        'supported',
        'unsupported',
        'recovered',
        'answerOk',
      ].map((k) => [k, ratio(k)]),
    ),
  };
}
