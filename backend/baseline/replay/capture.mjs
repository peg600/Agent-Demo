import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { buildApp } from '../../../apps/api/dist/app.js';
import { createWorkflowRepository } from '../../../apps/api/dist/repositories/workflow-repository.js';
import { isolatedDatabase } from '../../../tests/e2e/support/isolated-database.mjs';

const api = new URL('../../../apps/api/', import.meta.url);
const requireApi = createRequire(new URL('package.json', api));
const { Client } = requireApi('pg');
const { drizzle } = requireApi('drizzle-orm/node-postgres');
const { migrate } = requireApi('drizzle-orm/node-postgres/migrator');
const webOrigin = 'http://127.0.0.1:5174';
let instant = Date.parse('2026-12-16T00:00:00.000Z');
const clock = () => new Date(instant);
const sessionSecret = randomBytes(32).toString('hex');
const clientConversationId = '11111111-1111-4111-8111-111111111111';

async function prepare(client) {
  const {
    rows: [state],
  } = await client.query(
    "SELECT pg_try_advisory_lock(2061127, 38) AS locked, current_database() AS db, current_user AS owner, to_regnamespace('app') IS NULL AS fresh, to_regnamespace('workflow') IS NULL AS isolated",
  );
  assert.equal(state.db, 'gard_e2e_replay');
  assert.equal(state.owner, 'gard_python_owner');
  assert.ok(state.locked && state.isolated, 'Requires the dedicated replay database');
  if (state.fresh) {
    await migrate(drizzle(client), { migrationsFolder: fileURLToPath(new URL('drizzle/', api)) });
  }
  // Repeat runs create a new visitor. Never reset data or consume unfinished work.
  const {
    rows: [check],
  } = await client.query(
    "SELECT (SELECT max(created_at) FROM drizzle.__drizzle_migrations) AS revision, NOT EXISTS (SELECT FROM app.conversations WHERE client_conversation_id IS DISTINCT FROM $1) AND NOT EXISTS (SELECT FROM app.workflow_runs WHERE status NOT IN ('completed', 'cancelled')) AS safe",
    [clientConversationId],
  );
  assert.equal(Number(check.revision), 1797238727189);
  assert.ok(check.safe, 'Unexpected or unfinished conversations in the replay database');
}

// Drive the same repository calls as two workers. Keep model outputs and order fixed.
async function answer(repository, runId) {
  const plan = await repository.claim(clock(), 20);
  assert.equal(plan.runId, runId);
  const tasks = ['A', 'B', 'C'].map((taskId) => ({
    taskId,
    schemaVersion: 2,
    dependsOn: taskId === 'C' ? ['A'] : [],
    type: 'knowledge',
    question: '模拟问题' + taskId,
    arguments: {
      q: null,
      city: null,
      category: null,
      status: null,
      dateFrom: null,
      dateTo: null,
      recommend: false,
    },
  }));
  assert.ok(await repository.dispatchTasks(runId, plan.leaseToken, tasks, clock()));
  const claim = async (id) => {
    const next = await repository.claimTask(clock(), 20);
    assert.equal(next.runId, runId);
    assert.equal(next.task.taskId, id);
    return next;
  };
  const complete = async ({ task: { taskId }, leaseToken }) => {
    assert.ok(
      await repository.completeTask(
        runId,
        taskId,
        leaseToken,
        {
          schemaVersion: 2,
          taskId,
          outcome: 'insufficient_evidence',
          data: { kind: 'policy', coverage: [] },
          answer: '模拟答复' + taskId + '，暂无有效资料。',
          sources: [],
        },
        clock(),
      ),
    );
  };
  const a = await claim('A');
  const b = await claim('B');
  assert.equal(await repository.claimTask(clock(), 20), null);
  await complete(a);
  const c = await claim('C');
  assert.deepEqual(
    c.dependencies.map((dep) => dep.taskId),
    ['A'],
  );
  await complete(c);
  await complete(b);
}

async function stream(base, cookie, path, lastEventId) {
  const headers = { cookie, accept: 'text/event-stream' };
  if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);
  const response = await fetch(base + path, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const contentType = response.headers.get('content-type');
  assert.match(contentType, /^text\/event-stream/);
  const frames = (await response.text()).trim().split('\n\n');
  assert.equal(frames.shift(), 'retry: 2000');
  const conversation = path.startsWith('/api/conversations/');
  if (conversation) assert.equal(frames.pop(), 'event: idle\ndata: {}');
  const events = frames.map((frame) => {
    const [, id, data] = /^id: (\d+)\nevent: run-event\ndata: (.+)$/.exec(frame);
    const event = JSON.parse(data);
    assert.equal(Number(id), conversation ? event.conversationSeq : event.seq);
    return { id: Number(id), event: 'run-event', data: event };
  });
  return {
    path,
    lastEventId,
    status: response.status,
    contentType,
    retry: 2000,
    events,
    idle: conversation,
  };
}

async function capture(base, repository) {
  const http = [];
  let cookie;
  async function request(path, expected, body, origin = webOrigin) {
    const method = body ? 'POST' : 'GET';
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(cookie && { cookie }),
        ...(body && { origin, 'content-type': 'application/json' }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const json = await response.json();
    assert.equal(response.status, expected, method + ' ' + path + ' ' + JSON.stringify(json));
    const entry = {
      method,
      path,
      body,
      origin: body ? origin : undefined,
      status: response.status,
      response: json,
    };
    if (response.headers.has('set-cookie')) {
      const [token, ...attributes] = response.headers.get('set-cookie').split('; ');
      assert.ok(token.startsWith('gard_visitor=') && attributes.includes('HttpOnly'));
      cookie = token;
      entry.cookieAttributes = attributes;
    }
    http.push(entry);
    return json;
  }
  await request('/api/visitor-session', 403, {}, 'https://example.invalid');
  await request('/api/conversations', 401);
  await request('/api/visitor-session', 201, {});
  const { data } = await request('/api/conversations', 201, { clientConversationId });
  const conversation = '/api/conversations/' + data.id;
  // Cancel a first run so run.seq and conversationSeq never coincide on the second run.
  const first = await request(conversation + '/messages', 202, {
    clientMessageId: '22222222-2222-4222-8222-222222222222',
    content: '模拟取消',
  });
  await request('/api/runs/' + first.runId + '/cancel', 200, {});
  instant += 1000; // Snapshot ties sort by random run ID. Give the second run a distinct time.
  const input = {
    clientMessageId: '33333333-3333-4333-8333-333333333333',
    content: '模拟查询 A、B，再根据 A 查 C',
  };
  const start = performance.now();
  const accepted = await request(conversation + '/messages', 202, input);
  const acceptedMs = performance.now() - start;
  const duplicate = await request(conversation + '/messages', 200, input);
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.processing, 'queued');
  assert.deepEqual(duplicate, { ...accepted, duplicate: true });
  await request(conversation + '/messages', 409, { ...input, content: '模拟冲突' });
  const claimed = performance.now();
  await answer(repository, accepted.runId);
  if (process.argv[2] === '--measure')
    console.log({
      acceptedMs: Math.round(acceptedMs),
      dispatchMs: Math.round(performance.now() - claimed),
    });
  const runPath = '/api/runs/' + accepted.runId + '/events';
  const chatPath = conversation + '/events';
  const run = await stream(base, cookie, runPath);
  const chat = await stream(base, cookie, chatPath);
  assert.equal(chat.events[0].data.type, 'run.cancelled');
  assert.equal(chat.events[0].data.runId, first.runId);
  assert.equal(run.events.at(-1).data.type, 'run.completed');
  assert.equal(chat.events.length, run.events.length + 1);
  for (const [i, event] of run.events.entries()) {
    assert.equal(event.id, i + 1);
    assert.equal(event.data.runId, accepted.runId);
    assert.deepEqual(chat.events[i + 1].data, {
      ...event.data,
      conversationSeq: i + 2,
      userMessageId: accepted.data.id,
    });
  }
  const previews = run.events.filter(({ data }) => data.type.startsWith('answer.preview'));
  assert.deepEqual(
    previews.map(({ data }) => data.taskId),
    ['A', 'C', 'B'],
  );
  assert.deepEqual(
    previews.map(({ data }) =>
      [...data.message.matchAll(/模拟答复([ABC])/g)].map((m) => m[1]).join(''),
    ),
    ['A', 'AC', 'ACB'],
  );
  const cursor = previews[0].id;
  const runResume = await stream(base, cookie, runPath + '?after=' + cursor);
  const chatResume = await stream(base, cookie, chatPath + '?after=0', cursor + 1);
  assert.deepEqual(runResume.events, run.events.slice(cursor));
  assert.deepEqual(chatResume.events, chat.events.slice(cursor + 1));
  await request(runPath + '?after=' + chat.events.length, 400);
  await request(chatPath + '?after=' + (chat.events.length + 1), 400);
  const snapshot = await request(conversation + '/runs', 200);
  assert.equal(snapshot.eventCursor, chat.events.length);
  const history = await request(conversation + '/messages', 200);
  assert.equal(history.data.length, 3);
  assert.equal(history.data.at(-1).content, previews.at(-1).data.message);
  return { http, run, chat, runResume, chatResume };
}

// Stable, valid UUIDs are local to this trajectory and shared across both streams.
function normalize(trace) {
  const ids = new Map();
  return (
    JSON.stringify(trace, null, 2).replace(
      /[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}/g,
      (id) => {
        if (!ids.has(id))
          ids.set(id, '00000000-0000-4000-8000-' + String(ids.size + 1).padStart(12, '0'));
        return ids.get(id);
      },
    ) + '\n'
  );
}

const { GARD_MIGRATION_PASSWORD: password } = parseEnv(
  await readFile(new URL('../../../.local/migration.env', import.meta.url), 'utf8'),
);
if (!password) throw new Error('Missing replay password');
const url = new URL('postgresql://gard_python_owner@127.0.0.1:55433/gard_e2e_replay');
url.password = password;
process.env.DATABASE_URL = isolatedDatabase(url.href);
process.env.LANGFUSE_ENABLED = 'false';
const client = new Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 3000,
});
const repository = createWorkflowRepository();
const app = buildApp('silent', {
  clock,
  conversationConfig: () => ({ sessionSecret, webOrigin }),
  workflowRepository: repository,
  conversationStreamIdleMs: 50,
});
try {
  await client.connect();
  await prepare(client);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const trace = await capture(base, repository);
  if (process.argv[2] === '--measure') {
    for (let i = 1; i < 6; i++) await capture(base, repository);
  }
  const fixture = new URL('node.json', import.meta.url);
  const actual = normalize(trace);
  if (process.argv[2] === '--record') await writeFile(fixture, actual);
  else assert.deepEqual(JSON.parse(actual), JSON.parse(await readFile(fixture, 'utf8')));
  console.log({
    http: trace.http.length,
    run: trace.run.events.length,
    conversation: trace.chat.events.length,
    resumed: trace.chatResume.events.length,
  });
} finally {
  await app.close();
  await client.end();
}
