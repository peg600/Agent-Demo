// Opt-in only. Consumes the configured DeepSeek account with synthetic questions.
// Use the workspace build, not the already-running (possibly older) API image.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';

const api = createRequire(new URL('../../apps/api/package.json', import.meta.url));

async function inScratchDatabase(run) {
  const { Client } = api('pg');
  const url = URL.parse(process.env.DATABASE_URL);
  const comparison = process.env.GARD_PYTHON_COMPARISON === '1';
  if (
    !url ||
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    (comparison
      ? url.port !== '55433' || url.username !== 'gard_python_owner' || url.pathname !== '/postgres'
      : url.port !== '5433') ||
    url.search ||
    url.hash
  )
    throw Error('Expected project loopback PostgreSQL.');
  url.pathname = '/postgres';
  const admin = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const name = 'gard_e2e_live_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const connectionString = isolatedDatabase(url.href);
  const previous = new Map(
    ['DATABASE_URL', 'CHECKPOINT_DATABASE_URL', 'LANGFUSE_ENABLED', 'SESSION_SECRET'].map((key) => [
      key,
      process.env[key],
    ]),
  );
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE ' + name);
    try {
      Object.assign(process.env, {
        DATABASE_URL: connectionString,
        CHECKPOINT_DATABASE_URL: connectionString,
        LANGFUSE_ENABLED: 'false',
        SESSION_SECRET: randomUUID() + randomUUID(),
      });
      const db = new Client({ connectionString });
      await db.connect();
      try {
        const { drizzle } = api('drizzle-orm/node-postgres');
        const { migrate } = api('drizzle-orm/node-postgres/migrator');
        await migrate(drizzle(db), { migrationsFolder: 'apps/api/drizzle' });
        // These CLI entry points execute once per module URL. A second scratch
        // database in this process needs its own setup and seed, too.
        await import('../../apps/api/dist/db/setup-checkpoints.js?db=' + name);
        await import('../../apps/api/dist/db/sync-guardian.js?db=' + name);
        await run(db);
      } finally {
        await db.end();
      }
    } finally {
      // Creation had to succeed first. No FORCE, no configurable target.
      if (!comparison) await admin.query('DROP DATABASE ' + name);
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await admin.end();
  }
}

async function withAgent(run) {
  const { buildApp } = await import('../../apps/api/dist/app.js');
  const { createAgentEngine } = await import('../../apps/api/dist/agent/engine.js');
  const { createWorkflowWorker } = await import('../../apps/api/dist/agent/worker.js');
  const { createAuctionRepository } =
    await import('../../apps/api/dist/repositories/auction-repository.js');
  const { createWorkflowRepository } =
    await import('../../apps/api/dist/repositories/workflow-repository.js');
  const { createFormRepository } =
    await import('../../apps/api/dist/repositories/form-repository.js');
  const app = buildApp('silent');
  const auctions = createAuctionRepository();
  const repository = createWorkflowRepository();
  const forms = createFormRepository();
  const engine = createAgentEngine(auctions, 2);
  const worker = createWorkflowWorker(repository, engine, { concurrency: 2, forms, pollMs: 150 });
  try {
    assert.equal((await app.inject({ url: '/health/ready' })).statusCode, 200);
    worker.start();
    await run(app);
  } finally {
    await worker.stop();
    await Promise.all([
      engine.close(),
      auctions.close(),
      forms.close(),
      repository.close(),
      app.close(),
    ]);
  }
}

export async function ask(app, db, question) {
  const headers = { origin: process.env.WEB_ORIGIN };
  async function post(url, payload, expected) {
    const response = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(response.statusCode, expected, url);
    return response;
  }
  const session = await post('/api/visitor-session', {}, 201);
  headers.cookie = session.headers['set-cookie'].split(';')[0];
  const conversation = (
    await post('/api/conversations', { clientConversationId: randomUUID(), title: '隔离联调' }, 201)
  ).json().data.id;
  const url = '/api/conversations/' + conversation + '/messages';
  const start = Date.now();
  const { runId } = (
    await post(url, { clientMessageId: randomUUID(), content: question }, 202)
  ).json();
  assert.ok(runId);
  for (;;) {
    const run = (
      await db.query(
        'SELECT status,error_code,runtime_model_calls,runtime_tool_calls FROM app.workflow_runs WHERE id=$1',
        [runId],
      )
    ).rows[0];
    if (!['queued', 'running'].includes(run.status)) {
      const elapsed = Date.now() - start;
      // Only report stage times. No prompts, model output, or event text.
      const { rows: stages } = await db.query(
        `SELECT e.type, (extract(epoch FROM (e.created_at - r.created_at)) * 1000)::int AS ms
           FROM app.run_events e JOIN app.workflow_runs r ON r.id = e.run_id
          WHERE e.run_id=$1 AND e.type IN ('run.started','plan.ready','task.started','task.completed')
          ORDER BY e.seq`,
        [runId],
      );
      const tasks = (
        await db.query(
          'SELECT plan,status,result FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
          [runId],
        )
      ).rows;
      console.log(
        JSON.stringify({
          ms: elapsed,
          stages,
          ...run,
          tasks: tasks.map(({ plan, status, result }) => ({
            type: plan.type,
            status,
            outcome: result?.outcome,
            sources: result?.sources?.length,
            total: result?.data?.total,
          })),
        }),
      );
      assert.equal(run.status, 'completed');
      assert.ok(run.runtime_model_calls > 0);
      const history = (await app.inject({ url, headers })).json().data;
      const messages = history.filter((m) => m.role === 'assistant' && m.runId === runId);
      assert.equal(messages.length, 1);
      return { tasks, message: messages[0] };
    }
    if (Date.now() - start > 25000) throw Error('Live run did not finish');
    await wait(120);
  }
}

export async function withLiveAgent(run) {
  if (process.env.GARD_LIVE_AGENT !== '1') throw Error('Paid probe disabled');
  for (const [key, origin] of Object.entries({
    RAGFLOW_BASE_URL: 'http://127.0.0.1:8080',
    RERANK_BASE_URL: 'http://127.0.0.1:8082',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
  }))
    assert.ok(URL.parse(process.env[key])?.origin === origin, 'Unexpected provider');

  return inScratchDatabase((db) => withAgent((app) => run(app, db)));
}
