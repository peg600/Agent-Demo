import test from 'node:test';
import assert from 'node:assert/strict';
import catalogue from '../../apps/api/src/db/seeds/guardian-autumn-2026.json' with { type: 'json' };
import { withLiveAgent, ask } from './live-agent.mjs';
const enabled = process.env.GARD_LIVE_AGENT === '1';

test(
  'real supervisor, catalogue, policy and persistence on isolated PostgreSQL',
  { skip: !enabled },
  async () => {
    await withLiveAgent(async (app, db) => {
      const { tasks, message } = await ask(
        app,
        db,
        '请列出中国嘉德2026年秋季拍卖会北京的书画专场。另外，一般委托他人代领拍品要准备什么材料？',
      );
      const auction = tasks.find((t) => t.plan.type === 'auction');
      const policy = tasks.find((t) => t.plan.type === 'knowledge');
      const expected = catalogue.filter((s) => s.category === 'painting');
      assert.equal(expected.length, 5);
      assert.equal(auction?.result?.data?.total, expected.length);
      assert.deepEqual(
        auction.result.data.sessions.map((s) => s.sessionId).sort(),
        expected.map((s) => s.id).sort(),
      );
      assert.ok(expected.every((s) => message.content.includes(s.title)));
      assert.equal(policy?.plan.dependsOn.length, 0);
      assert.ok(
        policy?.result?.sources.some(
          (s) => s.excerpt.includes('提货授权书') && s.excerpt.includes('代理人证件'),
        ),
      );
      assert.ok(message.content.includes('提货授权书') && message.content.includes('代理人证件'));
      // Page through the same isolated catalogue and require exact once-only
      // coverage without another paid planning call.
      const { createAuctionRepository } =
        await import('../../apps/api/dist/repositories/auction-repository.js');
      const { executeAuction } = await import('../../apps/api/dist/agent/auction-graph.js');
      const repository = createAuctionRepository();
      try {
        const actual = [];
        for (let page = 1; page <= Math.ceil(catalogue.length / 5); page++) {
          const response = await executeAuction(
            {
              auctions: repository,
              model: { generate: async () => assert.fail('Unexpected model call') },
            },
            {
              ...auction.plan,
              selectedSession: undefined,
              selectedEvent: undefined,
              arguments: {
                ...auction.plan.arguments,
                intent: 'sessions',
                q: null,
                category: null,
                subject: null,
                status: null,
                dateFrom: '2026-01-01',
                dateTo: '2026-12-31',
                endedBy: null,
                city: '北京',
                eventQuery: '2026年秋季拍卖会',
                recommend: false,
                page,
              },
            },
            [],
            { signal: AbortSignal.timeout(5000) },
          );
          assert.equal(response.data.total, catalogue.length);
          assert.ok(response.answer.includes('第 ' + page + '/'));
          actual.push(...response.data.sessions.map((s) => s.sessionId));
        }
        assert.deepEqual(actual.sort(), catalogue.map((s) => s.id).sort());
      } finally {
        await repository.close();
      }
    });
  },
);

// Run with GARD_TRACE_PROBE=1 after the API build. A loopback collector
// receives only synthetic observations. The probe never contacts Langfuse.
test(
  'trace context survives a coordinator and two task processes',
  { skip: process.env.GARD_TRACE_PROBE !== '1' },
  async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { randomUUID } = await import('node:crypto');
    const { runTraceId } = await import('../../apps/api/dist/adapters/tracing.js');
    let batches = 0;
    const collector = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        batches++;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{}');
      });
    });
    collector.listen(0, '127.0.0.1');
    await once(collector, 'listening');
    const runId = randomUUID();
    const sessionId = randomUUID();
    const program = `
    import {createRequire} from 'node:module';
    import {resolve} from 'node:path';
    import {traceRun,shutdownTracing,flushTracing} from './apps/api/dist/adapters/tracing.js';
    const api=createRequire(resolve('apps/api/package.json'));
    const {trace}=api('@opentelemetry/api');
    const options=JSON.parse(process.argv[1]);
    const info=await traceRun(options.taskId?'agent.task':'agent.run',options,async()=>{
      const span=trace.getActiveSpan();
      if (!span) throw Error('Trace not active');
      return span.spanContext();
    });
    await flushTracing();
    await shutdownTracing();
    process.stdout.write(JSON.stringify({traceId:info.traceId,spanId:info.spanId}));
  `;
    try {
      const traces = await Promise.all(
        [
          {},
          { taskId: 'A', role: 'auction' },
          { taskId: 'B', parentTaskIds: ['A'], role: 'policy' },
        ].map(async (fields) => {
          const { stdout } = await promisify(execFile)(
            process.execPath,
            [
              '--input-type=module',
              '-e',
              program,
              JSON.stringify({
                runId,
                sessionId,
                graphVersion: 'agent-v2',
                attempt: 1,
                resumed: false,
                ...fields,
              }),
            ],
            {
              windowsHide: true,
              timeout: 30000,
              env: {
                ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
                LANGFUSE_ENABLED: 'true',
                LANGFUSE_PUBLIC_KEY: 'fixture-public',
                LANGFUSE_SECRET_KEY: 'fixture-private',
                LANGFUSE_BASE_URL: 'http://127.0.0.1:' + collector.address().port,
              },
            },
          );
          return JSON.parse(stdout);
        }),
      );
      assert.ok(traces.every((t) => t.traceId === runTraceId(sessionId, runId)));
      assert.equal(new Set(traces.map((t) => t.spanId)).size, 3);
      assert.ok(batches >= 3);
    } finally {
      collector.closeAllConnections();
      collector.close();
    }
  },
);
