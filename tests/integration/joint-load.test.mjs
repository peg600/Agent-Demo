// Opt in with GARD_LIVE_JOINT=1 after pnpm build. Local Docker services only.
// The metric covers a real retrieval + rerank, excluding planning, generation and UI.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

const probes = [
  ['委托他人代领拍品需要准备什么材料？', '委托他人代领拍品需要准备提货授权书和代理人证件。'],
  ['拍卖预展的参观时间是什么时候？', '拍卖预展的参观时间是每天上午九点到下午五点。'],
];

function runLotLifecycle() {
  // Reuse the fully asserted scratch-only test (including its guarded finally
  // blocks). Never kill this child on a retrieval error: let it finish cleanup.
  const { NODE_TEST_CONTEXT: parentContext, ...env } = process.env;
  void parentContext;
  const start = performance.now();
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--test', '--test-reporter=tap', 'tests/integration/lot-live.test.mjs'],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        env: {
          ...env,
          GARD_LIVE_LOT_RELEASES: '1',
          GARD_LIVE_LOTS: '0',
          GARD_RELEASE_LOCAL: '0',
        },
        windowsHide: true,
      },
      (error, stdout) => {
        if (
          error ||
          !stdout.includes('5 published, 5 idempotent restages') ||
          !stdout.includes('# pass 1')
        )
          reject(
            new Error(
              'Isolated lot lifecycle failed or was skipped. Run its dedicated test for details.',
            ),
          );
        else resolve(Math.round(performance.now() - start));
      },
    );
  });
}

async function compare(t, ask) {
  // Serial client, fixed think time. Warm both queries before recording.
  for (const [i] of probes.entries()) {
    for (let attempt = 1; ; attempt++) {
      try {
        await ask(i);
        break;
      } catch (error) {
        if (attempt >= 6) throw error;
        await wait(500);
      }
    }
  }
  async function sample(keepGoing) {
    const durations = [];
    let failures = 0;
    while (keepGoing(durations.length)) {
      const start = performance.now();
      try {
        await ask(durations.length % probes.length);
      } catch {
        failures++;
      }
      durations.push(performance.now() - start);
      await wait(100);
    }
    durations.sort((a, b) => a - b);
    const percentile = (p) => Math.round(durations[Math.ceil(durations.length * p) - 1] * 10) / 10;
    return {
      requests: durations.length,
      failures,
      p50ms: percentile(0.5),
      p95ms: percentile(0.95),
    };
  }
  const baseline = await sample((n) => n < 30);
  let running = true;
  const [lotLifecycleMs, concurrent] = await Promise.all([
    runLotLifecycle().finally(() => {
      running = false;
    }),
    sample((n) => running && n < 600),
  ]);
  t.diagnostic(JSON.stringify({ baseline, concurrent, lotLifecycleMs }));
  assert.ok(concurrent.requests >= 20, 'Too few overlapping requests for a percentile');
  assert.equal(baseline.failures, 0);
  assert.equal(concurrent.failures, 0);
}

test(
  'isolated RAGFlow and TEI under concurrent lot publication and recovery',
  { skip: process.env.GARD_LIVE_JOINT !== '1' },
  async (t) => {
    const { withTestDataset } = await import('../../apps/ingestion/dist/ragflow-stage.js');
    const { createKnowledgeRetriever } = await import('../../apps/api/dist/adapters/ragflow.js');
    const { createKnowledgeReranker } =
      await import('../../apps/api/dist/adapters/tei-reranker.js');
    assert.equal(process.env.RERANK_BASE_URL?.replace(/\/$/, ''), 'http://127.0.0.1:8082');
    const ranker = createKnowledgeReranker({
      RERANK_BASE_URL: process.env.RERANK_BASE_URL,
      RERANK_MODE: 'cross_encoder',
    });
    const signal = AbortSignal.timeout(180_000);
    const dir = await mkdtemp(join(tmpdir(), 'gard-load-'));
    const file = join(dir, 'sources.json');
    t.after(async () => {
      await unlink(file).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      await rmdir(dir);
    });
    await withTestDataset(
      async (sink) => {
        const blocks = probes.map(([, text], i) => ({ location: 'page:' + (i + 1), text }));
        const digest = createHash('sha256').update(JSON.stringify(blocks)).digest('hex');
        const doc = await sink.stage({ format: 'pdf', digest, blocks });
        const source = {
          datasetId: doc.datasetId,
          documentId: doc.documentId,
          version: doc.digest,
          title: '联调合成须知',
          approved: true,
          effectiveAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          url: null,
        };
        await writeFile(file, JSON.stringify({ sources: [source] }));
        const retriever = createKnowledgeRetriever({
          ...process.env,
          KNOWLEDGE_RELEASES: 'file',
          KNOWLEDGE_SOURCES_PATH: file,
          RAGFLOW_DATASET_IDS: doc.datasetId,
        });
        await compare(t, async (i) => {
          const [question, expected] = probes[i];
          const chunks = await retriever.retrieve(question, signal);
          assert.ok(chunks.length > 0 && chunks.every((c) => c.documentId === doc.documentId));
          const [best] = await ranker.rank(
            question,
            chunks.map((c) => c.text),
            signal,
          );
          assert.equal(chunks[best.index].id, doc.locations[i].chunkId);
          assert.equal(chunks[best.index].text, expected);
        });
      },
      signal,
      { ...process.env, GARD_LIVE_DOCLING: '1' },
    );
  },
);
