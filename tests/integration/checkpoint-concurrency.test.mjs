import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentEngine } from '../../apps/api/dist/agent/engine.js';
import {
  createBusinessProvider,
  fixtureDeepSeekKey,
  fixtureModel,
} from '../e2e/support/business-provider.mjs';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';

const requireApi = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { PostgresSaver } = requireApi('@langchain/langgraph-checkpoint-postgres');
const { Pool } = requireApi('pg');

test('three concurrent runs can persist independent final checkpoints while holding their locks', async () => {
  const databaseUrl = isolatedDatabase(process.env.GARD_E2E_DATABASE_URL);
  const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 3000 });
  const saver = new PostgresSaver(pool, undefined, { schema: 'workflow' });
  const provider = createBusinessProvider();
  const count = 3;
  const engine = createAgentEngine(
    { recommendations: async () => ({ data: [], isDemo: true }) },
    count,
  );
  const runIds = Array.from({ length: count }, () => randomUUID());
  const controller = new AbortController();
  let guard;
  let runs;
  try {
    await saver.setup();
    guard = await pool.connect();
    // Hold every run at its fence until each has checked out its own database session.
    for (const runId of runIds) {
      await guard.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        `gard:qa-v1:${runId}`,
      ]);
    }
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    Object.assign(process.env, {
      CHECKPOINT_DATABASE_URL: databaseUrl,
      DEEPSEEK_API_KEY: fixtureDeepSeekKey,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      DEEPSEEK_CHAT_MODEL: fixtureModel,
      LANGFUSE_ENABLED: 'false',
    });
    runs = Promise.allSettled(
      runIds.map((runId, index) =>
        engine.execute(
          {
            runId,
            checkpointId: runId,
            graphVersion: 'agent-v2',
            executionMode: index % 2 === 0 ? 'standard' : 'read_only',
            conversationId: randomUUID(),
            input: '请推荐北京的书画拍场',
            history: [],
          },
          { signal: controller.signal, emit: async () => {} },
        ),
      ),
    );
    const deadline = Date.now() + 5000;
    while (true) {
      const { rows } = await guard.query(
        `SELECT count(*)::int AS polling FROM pg_stat_activity
          WHERE datname = current_database() AND query LIKE 'SELECT pg_try_advisory_lock(hashtextextended%'`,
      );
      if (rows[0].polling === count) break;
      assert.ok(Date.now() < deadline, 'all runs must enter the lock barrier');
      await delay(25);
    }
    await guard.query('SELECT pg_advisory_unlock_all()');
    const results = await runs;
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      assert.match(result.value.answer, /没有符合条件的拍场/);
      const saved = await saver.getTuple({ configurable: { thread_id: runIds[index] } });
      assert.equal(saved.checkpoint.channel_values.input.runId, runIds[index]);
      assert.equal(saved.checkpoint.channel_values.input.graphVersion, 'agent-v2');
      assert.equal(
        saved.checkpoint.channel_values.input.executionMode,
        index % 2 === 0 ? 'standard' : 'read_only',
      );
      assert.deepEqual(saved.checkpoint.channel_values.final, result.value);
    }
  } finally {
    controller.abort();
    guard?.release(true);
    await runs;
    await engine.close();
    await pool.end();
    if (provider.listening) await new Promise((resolve) => provider.close(resolve));
  }
});
