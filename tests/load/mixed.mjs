import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { measureResources } from './resources.mjs';

const { values } = parseArgs({
  options: {
    api: { type: 'string', default: 'http://127.0.0.1:53101' },
    origin: { type: 'string', default: 'http://127.0.0.1:5173' },
    workers: { type: 'string' },
    concurrency: { type: 'string', default: '1' },
    'worker-ids': { type: 'string' },
    'postgres-id': { type: 'string' },
    rounds: { type: 'string', default: '4' },
    out: { type: 'string' },
  },
});
const api = new URL(values.api);
const workers = Number(values.workers);
const concurrency = Number(values.concurrency);
const workerIds = values['worker-ids']?.split(',');
if (!Number.isInteger(concurrency) || concurrency < 1)
  throw new Error('Specify a positive integer for --concurrency');
if (
  Boolean(workerIds) !== Boolean(values['postgres-id']) ||
  (workerIds && (workerIds.length !== workers || new Set(workerIds).size !== workers))
)
  throw new Error('Provide a distinct container ID per worker and one PostgreSQL container ID');
const rounds = Number(values.rounds);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname) || api.protocol !== 'http:')
  throw new Error('Use a loopback URL for the isolated benchmark API');
if (![1, 2, 4].includes(workers) || !Number.isInteger(rounds) || rounds < 1 || rounds > 20)
  throw new Error('Specify --workers 1, 2 or 4, and optionally --rounds 1..20');

// Interleave four requests of each kind. Shift the first kind each round; keep
// exactly the same ordering and simultaneous burst size across worker counts.
const cases = [
  {
    kind: 'rag',
    question: '拍卖预展是什么？',
    fact: '演示预展是正式开拍前供访客现场查看拍品的活动。',
    source: '演示预展须知',
  },
  {
    kind: 'faq',
    question: '本地演示怎么查看拍卖图录？',
    fact: '可以从演示拍场详情打开该场的图录。',
    source: '演示图录使用说明',
  },
  {
    kind: 'catalogue',
    question: '请推荐北京的书画拍场',
    fact: '目录：/sessions/demo-session-autumn-ink',
  },
];
const burstSize = 12;
let cookie;

async function request(path, data, signal = AbortSignal.timeout(10_000)) {
  const headers = { origin: values.origin };
  if (cookie) headers.cookie = cookie;
  if (data !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(new URL(path, api), {
    method: data === undefined ? 'GET' : 'POST',
    headers,
    body: JSON.stringify(data),
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error('HTTP ' + res.status + ' on ' + path);
  }
  return res;
}

async function* events(response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream'))
    throw new Error('Expected SSE event stream');
  let pending = '';
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    pending += part;
    // The Fastify route writes LF separated event-stream frames.
    let boundary;
    while ((boundary = pending.indexOf('\n\n')) !== -1) {
      const lines = pending.slice(0, boundary).split('\n');
      pending = pending.slice(boundary + 2);
      const line = lines.find((line) => line.startsWith('data: '));
      if (line) yield JSON.parse(line.slice(6));
    }
  }
}

async function measure(testCase, conversationId, round, slot, batchStart) {
  const start = performance.now();
  const signal = AbortSignal.timeout(22_000);
  const sample = {
    round,
    slot,
    kind: testCase.kind,
    launchOffsetMs: Math.round(start - batchStart),
    runId: null,
    claims: 0,
    queueMs: null,
    firstAnswerMs: null,
    executionMs: null,
    outcome: 'stream_incomplete',
  };
  try {
    const res = await request(
      '/api/conversations/' + conversationId + '/messages',
      {
        clientMessageId: randomUUID(),
        content: testCase.question,
      },
      signal,
    );
    const sent = await res.json();
    if (res.status !== 202 || sent.processing !== 'queued' || !sent.runId || sent.duplicate)
      throw new Error('Expected a newly queued run');
    sample.runId = sent.runId;
    // New independent messages share their creation time with their run. API
    // and worker timestamps use the same Docker host clock. This includes ingress.
    const created = Date.parse(sent.data.createdAt);
    let claimed;
    let answerValidated = false;
    let sourceValidated = !testCase.source;
    const response = await request('/api/runs/' + sent.runId + '/events', undefined, signal);
    for await (const event of events(response)) {
      if (event.runId !== sent.runId) throw new Error('Unexpected run ID in event stream');
      if (event.type === 'run.started') {
        sample.claims++;
        if (claimed === undefined) {
          claimed = Date.parse(event.createdAt);
          sample.queueMs = claimed - created;
        }
      }
      if (event.type === 'answer.preview' || event.type === 'answer.delta') {
        const matches = event.message.includes(testCase.fact);
        if (matches && sample.firstAnswerMs === null)
          sample.firstAnswerMs = Math.round(performance.now() - start);
        if (event.type === 'answer.delta') answerValidated = matches;
      }
      if (event.type === 'source' && event.message === testCase.source) sourceValidated = true;
      if (event.type === 'answer.no_evidence') sample.outcome = 'no_evidence';
      if (event.type === 'answer.feedback') sample.outcome = 'feedback';
      if (['run.completed', 'run.failed', 'run.cancelled'].includes(event.type)) {
        if (claimed !== undefined) sample.executionMs = Date.parse(event.createdAt) - claimed;
        if (event.type === 'run.failed') {
          const detail = await (await request('/api/runs/' + sent.runId, undefined, signal)).json();
          sample.outcome = detail.data.errorCode === 'RUN_TIMEOUT' ? 'run_timeout' : 'run_failed';
        } else if (event.type === 'run.cancelled') sample.outcome = 'cancelled';
        else if (sample.outcome === 'stream_incomplete')
          sample.outcome = answerValidated && sourceValidated ? 'ok' : 'wrong_answer_or_source';
        break;
      }
    }
  } catch (error) {
    sample.outcome = signal.aborted ? 'client_timeout' : 'request_error';
    sample.error = signal.aborted ? 'Client gave up after 22s' : error.message;
  }
  return sample;
}

function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  function percentile(p) {
    return sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  }
  return {
    n: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted.at(-1) ?? null,
  };
}

function summary(samples) {
  const ok = samples.filter((s) => s.outcome === 'ok');
  const onTime = ok.filter((s) => s.firstAnswerMs !== null && s.firstAnswerMs <= 15_000);
  const outcomes = {};
  for (const sample of samples) outcomes[sample.outcome] = (outcomes[sample.outcome] ?? 0) + 1;
  return {
    n: samples.length,
    outcomes,
    failureRate: 1 - ok.length / samples.length,
    within15s: onTime.length,
    within15sRate: onTime.length / samples.length,
    noObservedStart: samples.filter((s) => s.claims === 0).length,
    repeatedClaims: samples.filter((s) => s.claims > 1).length,
    noValidatedFirstAnswer: samples.filter((s) => s.firstAnswerMs === null).length,
    queueMs: distribution(samples.map((s) => s.queueMs)),
    firstAnswerMs: distribution(ok.map((s) => s.firstAnswerMs)),
    executionMs: distribution(samples.map((s) => s.executionMs)),
  };
}

async function batch(count, round) {
  const ids = [];
  for (let slot = 0; slot < count; slot++) {
    const res = await request('/api/conversations', {
      clientConversationId: randomUUID(),
      title: 'Worker 混合压测',
    });
    ids.push((await res.json()).data.id);
  }
  const batchStart = performance.now();
  return Promise.all(
    ids.map((id, slot) =>
      measure(cases[(slot + round) % cases.length], id, round, slot, batchStart),
    ),
  );
}

const session = await request('/api/visitor-session', {});
cookie = session.headers.get('set-cookie')?.split(';')[0];
await session.arrayBuffer();
if (!cookie) throw new Error('Synthetic visitor was not established');
const warmup = await batch(cases.length, 0);
if (warmup.some((s) => s.outcome !== 'ok')) {
  console.error(JSON.stringify({ warmup }));
  throw new Error('Warm-up did not receive all three expected answers and sources');
}
const samples = [];
async function runRounds() {
  for (let round = 1; round <= rounds; round++) {
    samples.push(...(await batch(burstSize, round)));
  }
}
const resources = workerIds
  ? await measureResources(workerIds, values['postgres-id'], runRounds)
  : await runRounds();
const report = {
  generatedAt: new Date().toISOString(),
  configuredWorkers: workers,
  concurrencyPerWorker: concurrency,
  resources,
  rounds,
  burstSize,
  warmup,
  overall: summary(samples),
  byKind: Object.fromEntries(
    cases.map(({ kind }) => [kind, summary(samples.filter((s) => s.kind === kind))]),
  ),
  byRound: Array.from({ length: rounds }, (_, i) =>
    summary(samples.filter((s) => s.round === i + 1)),
  ),
  samples,
};
const json = JSON.stringify(report, null, 2) + '\n';
if (values.out) await writeFile(values.out, json);
console.log(values.out ? JSON.stringify(report.overall) : json);
if (
  report.overall.failureRate ||
  report.overall.repeatedClaims ||
  report.overall.queueMs.n < samples.length
)
  process.exitCode = 1;
