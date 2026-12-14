import { execFileSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { grade, summary } from './benchmark-metrics.mjs';
import allCases from '../../evals/benchmarks/customer.json' with { type: 'json' };
import { measureWork } from './benchmark-load.mjs';
import { withLiveAgent } from './live-agent.mjs';
const fixtures = allCases.filter(
  (c) => !process.env.GARD_BENCH_CASE || c.id === process.env.GARD_BENCH_CASE,
);
assert.ok(fixtures.length);
const mode = process.argv[2];
const rates =
  process.env.BENCH_INPUT_PER_MILLION && process.env.BENCH_OUTPUT_PER_MILLION
    ? {
        input: Number(process.env.BENCH_INPUT_PER_MILLION),
        output: Number(process.env.BENCH_OUTPUT_PER_MILLION),
      }
    : null;
if (rates) assert.ok(Object.values(rates).every((n) => Number.isFinite(n) && n >= 0));
const revision = 'c4c3ac88b4b32a3820f5cd9b978dee2297f52405';
const repeats = Number(process.env.GARD_BENCH_REPEAT ?? 1);
assert.ok(
  ['legacy', 'single', 'supervisor', 'concurrent', 'recovery'].includes(mode) &&
    Number.isInteger(repeats) &&
    repeats >= 1 &&
    repeats <= (mode === 'concurrent' && process.env.GARD_BENCH_SUSTAIN === '1' ? 12 : 4),
);
assert.equal(process.env.GARD_LIVE_BENCH, '1');
process.env.GARD_LIVE_AGENT = '1';
process.env.KNOWLEDGE_RELEASES = 'file';
process.env.LOT_SEARCH_ENABLED = 'false';
const root = new URL('../../', import.meta.url);
const dist = new URL('apps/api/dist/', root);
if (mode === 'legacy') {
  // Load the actual pinned implementation in this child only. No checkout and
  // no edits to the shared working tree, migrations, secrets or API build.
  const ts = await import('typescript');
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  const files = new Set(
    git('ls-tree', '-r', '--name-only', revision, 'apps/api/src').split(/\r?\n/),
  );
  registerHooks({
    load(url, ctx, next) {
      if (!url.startsWith(dist.href) || !url.split('?')[0].endsWith('.js')) return next(url, ctx);
      const path =
        'apps/api/src/' + url.slice(dist.href.length).split('?')[0].replace(/\.js$/, '.ts');
      assert.ok(files.has(path), 'Missing pinned source ' + path);
      const source = ts.transpileModule(git('show', revision + ':' + path), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      return { format: 'module', shortCircuit: true, source };
    },
  });
} else if (mode === 'single') {
  registerHooks({
    resolve(specifier, ctx, next) {
      if (
        ctx.parentURL === new URL('./live-agent.mjs', import.meta.url).href &&
        specifier.endsWith('/dist/agent/engine.js')
      )
        return { url: new URL('./benchmark-single.mjs', import.meta.url).href, shortCircuit: true };
      return next(specifier, ctx);
    },
  });
}
// Count actual model HTTP attempts, local RAGFlow/reranker HTTP calls and
// paged/detail catalogue SQL reads, excluding counts and lease/bookkeeping SQL.
// Only digests are used for duplicates. No questions, answers or headers logged.
const api = createRequire(new URL('apps/api/package.json', root));
const pg = api('pg');
const query = pg.Client.prototype.query;
const send = globalThis.fetch;
let meter = null;
const count = (m, kind, data) => {
  const key = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  if (m.seen.has(key)) m.duplicates++;
  m.seen.add(key);
  m[kind]++;
};
pg.Client.prototype.query = function (sql, ...args) {
  const text = typeof sql === 'string' ? sql : sql?.text;
  if (meter && /^\s*SELECT\s+[ea]\.id,/i.test(text) && /FROM app\.auction/.test(text))
    count(meter, 'tools', [text, args[0]]);
  return query.call(this, sql, ...args);
};
globalThis.fetch = async (url, init) => {
  const m = meter;
  if (!m) return send(url, init);
  const dest = new URL(url);
  const model = dest.origin === 'https://api.deepseek.com';
  const local = ['http://127.0.0.1:8080', 'http://127.0.0.1:8082'].includes(dest.origin);
  if (model || local) count(m, model ? 'models' : 'tools', [dest.pathname, init?.body]);
  const response = await send(url, init);
  if (model)
    m.pending.push(
      response
        .clone()
        .json()
        .then(({ usage }) => {
          if (usage) {
            m.inputTokens += usage.input_tokens;
            m.outputTokens += usage.output_tokens;
            m.measuredResponses++;
          }
        })
        .catch(() => {}),
    );
  return response;
};
async function ask(app, db, fixture) {
  const headers = { origin: process.env.WEB_ORIGIN };
  async function request(method, url, payload, status) {
    const res = await app.inject({ method, url, headers, payload });
    assert.equal(res.statusCode, status, method + ' ' + url);
    return res;
  }
  const visitor = await request('POST', '/api/visitor-session', {}, 201);
  headers.cookie = visitor.headers['set-cookie'].split(';')[0];
  const conversation = (
    await request(
      'POST',
      '/api/conversations',
      { clientConversationId: randomUUID(), title: '同题标注基准' },
      201,
    )
  ).json().data.id;
  const url = '/api/conversations/' + conversation;
  const start = performance.now(),
    cpu = process.cpuUsage();
  const m = (meter = {
    models: 0,
    tools: 0,
    duplicates: 0,
    inputTokens: 0,
    outputTokens: 0,
    measuredResponses: 0,
    seen: new Set(),
    pending: [],
  });
  const { runId } = (
    await request(
      'POST',
      url + '/messages',
      { clientMessageId: randomUUID(), content: fixture.question },
      202,
    )
  ).json();
  assert.ok(runId);
  let run;
  let resumed = false;
  let firstMs = null;
  do {
    run = (
      await db.query(
        `SELECT status,error_code,exists(SELECT 1 FROM app.run_events WHERE run_id=$1 AND type LIKE 'answer.preview%') AS preview FROM app.workflow_runs WHERE id=$1`,
        [runId],
      )
    ).rows[0];
    if (run.preview && firstMs === null) firstMs = performance.now() - start;
    if (run.status === 'waiting_input' && fixture.choose && !resumed) {
      const options = (await request('GET', url + '/clarifications', undefined, 200)).json().data;
      const option = options.find(
        (o) => o.runId === runId && o.choices.some((c) => c.label.includes(fixture.choose)),
      );
      if (!option) break;
      await request(
        'POST',
        url + '/clarifications',
        {
          runId,
          taskId: option.taskId,
          version: option.version,
          choiceId: option.choices.find((c) => c.label.includes(fixture.choose)).id,
        },
        202,
      );
      resumed = true;
      continue;
    }
    if (!['queued', 'running'].includes(run.status)) break;
    await wait(50);
  } while (performance.now() - start < 30000);
  const elapsedMs = Math.round(performance.now() - start);
  if (run.status === 'completed') firstMs ??= elapsedMs;
  meter = null;
  const used = process.cpuUsage(cpu);
  const tasks = (
    await db.query(
      'SELECT plan,result FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
      [runId],
    )
  ).rows;
  const messages = (await request('GET', url + '/messages', undefined, 200)).json().data;
  const message = messages.find((m) => m.runId === runId && m.role === 'assistant');
  await Promise.all(m.pending);
  const metrics = grade(fixture, tasks, message, resumed);
  return {
    id: fixture.id,
    resumed,
    branches: tasks.map((t) => [t.plan.type, t.plan.dependsOn.length, t.result?.outcome]),
    status: run.status,
    error: run.error_code,
    firstMs: firstMs === null ? null : Math.round(firstMs),
    elapsedMs,
    timedOut: Number(/TIMEOUT/.test(run.error_code ?? '') || (elapsedMs >= 15000 && !resumed)),
    models: m.models,
    tools: m.tools,
    duplicates: m.duplicates,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    measuredResponses: m.measuredResponses,
    peakRssMiB: Math.ceil(process.resourceUsage().maxRSS / 1024),
    cpuMs: Math.round((used.system + used.user) / 1000),
    ...metrics,
    answerOk: metrics.answerOk && run.status === 'completed',
  };
}
await withLiveAgent(async (app, db) =>
  measureWork(mode, async (active) => {
    const rows = [];
    // A separate visitor per case. Keep the extended soak below the service's
    // 20-session/minute limit without changing the application or timer.
    const gap = mode === 'concurrent' && process.env.GARD_BENCH_SUSTAIN === '1' ? 3150 : 0;
    let next = 0;
    for (let round = 0; round < repeats; round++)
      for (const fixture of fixtures) {
        if (gap && next > performance.now()) await wait(next - performance.now());
        next = performance.now() + gap;
        const started = active();
        const row = await ask(app, db, fixture);
        if (mode === 'concurrent' || mode === 'recovery') row.overlap = started && active();
        rows.push(row);
        console.log('benchmark-row ' + JSON.stringify({ mode, round, ...row }));
      }
    console.log(
      'benchmark-summary ' +
        JSON.stringify({
          mode,
          revision: mode === 'legacy' ? revision : 'workspace',
          rates,
          ...summary(rows, rates),
        }),
    );
  }),
);
