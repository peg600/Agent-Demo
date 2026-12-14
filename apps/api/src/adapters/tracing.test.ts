import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { trace } from '@opentelemetry/api';
import type { LangfuseSpanProcessorParams } from '@langfuse/otel';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-node';
import { z } from 'zod';
import Fastify from 'fastify';
import type { AgentEngine, WorkflowRepository } from '../agent/ports.js';
import { createWorkflowWorker } from '../agent/worker.js';
import { registerConversationRoutes } from '../routes/conversations.js';
import { notFound, type ConversationRepository } from '../repositories/conversation-repository.js';
import { createStructuredModel } from './deepseek.js';
import { answerFastKnowledge } from '../tools/knowledge.js';
import { meteredTool, onlineRuntime, supervisorModel } from '../agent/online-runtime.js';
import { defineTool } from '@gard/agent-runtime';
import { flushTracing, shutdownTracing, traceRun, runTraceId } from './tracing.js';

const exporter = new InMemorySpanExporter();
let processorOptions: LangfuseSpanProcessorParams | undefined;
vi.mock('@langfuse/otel', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@langfuse/otel')>();
  return {
    ...sdk,
    LangfuseSpanProcessor: class extends sdk.LangfuseSpanProcessor {
      constructor(options: LangfuseSpanProcessorParams) {
        super({ ...options, exporter });
        processorOptions = options;
      }
    },
  };
});

const marker = '虚构客户阿澄，样例路42号，Bearer test-token-only';
const root = {
  sessionId: '9239bf1e-49bf-48e6-94d2-e5870a323626',
  runId: '1d5d91cf-ca08-4227-addd-2f22166f57fd',
  graphVersion: 'agent-v2' as const,
  attempt: 1,
  resumed: false,
};

function response(content: string) {
  return Response.json({
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: content }],
      },
    ],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  });
}

function generate() {
  const model = createStructuredModel({
    DEEPSEEK_API_KEY: 'test-model-key-only',
    DEEPSEEK_CHAT_MODEL: 'fixture-model',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:3102',
  });
  return traceRun('agent.run', root, () =>
    model.generate(
      'example',
      z.object({ answer: z.string() }),
      marker,
      { history: [marker], evidence: [marker], contact: marker },
      new AbortController().signal,
    ),
  );
}

describe('Langfuse exporter payload', () => {
  beforeAll(() => {
    vi.stubEnv('LANGFUSE_ENABLED', 'true');
    vi.stubEnv('LANGFUSE_PUBLIC_KEY', 'test-public-key-only');
    vi.stubEnv('LANGFUSE_SECRET_KEY', 'test-secret-key-only');
    vi.stubEnv('LANGFUSE_BASE_URL', '');
  });
  beforeEach(() => exporter.reset());
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    await shutdownTracing();
    vi.unstubAllEnvs();
  });

  it('exports only approved API sends and links the receipt without copying its contents', async () => {
    const app = Fastify();
    const origin = 'http://127.0.0.1:5173';
    const input = { clientMessageId: crypto.randomUUID(), content: marker };
    const accepted = {
      data: {
        id: crypto.randomUUID(),
        role: 'user' as const,
        conversationId: root.sessionId,
        ...input,
        sequence: 1,
        createdAt: new Date().toISOString(),
        runId: root.runId,
        sources: [],
      },
      duplicate: false,
      processing: 'queued' as const,
      runId: root.runId,
    };
    const send = vi.fn<ConversationRepository['send']>().mockResolvedValue(accepted);
    const prepareChat = vi
      .fn<NonNullable<ConversationRepository['prepareChat']>>()
      .mockRejectedValueOnce(notFound())
      .mockResolvedValueOnce({ duplicate: false, draft: null })
      .mockResolvedValueOnce({ duplicate: true, result: { ...accepted, duplicate: true } });
    await registerConversationRoutes(
      app,
      {
        send,
        prepareChat,
        establishSession: vi.fn(),
        create: vi.fn(),
        list: vi.fn(),
        detail: vi.fn(),
        history: vi.fn(),
        close: vi.fn(),
      },
      () => new Date(),
      () => ({ sessionSecret: 'x'.repeat(32), webOrigin: origin }),
    );
    try {
      const url = `/api/conversations/${root.sessionId}/messages`;
      const sessionToken = 'y'.repeat(43);
      const headers = { origin, cookie: `gard_visitor=${sessionToken}` };
      const post = { method: 'POST' as const, url, headers, payload: input };
      expect((await app.inject({ ...post, headers: { origin } })).statusCode).toBe(401);
      expect((await app.inject(post)).statusCode).toBe(404);
      expect((await app.inject(post)).statusCode).toBe(202);
      expect((await app.inject(post)).statusCode).toBe(200);
      expect(send).toHaveBeenCalledOnce();
      await flushTracing();
      const spans = exporter.getFinishedSpans();
      expect(spans.map((span) => span.name)).toEqual(['api.message']);
      const attributes = JSON.stringify(spans[0]!.attributes);
      expect(attributes).toContain(root.sessionId);
      expect(attributes).toContain(root.runId);
      for (const sensitive of [marker, sessionToken, input.clientMessageId]) {
        expect(attributes).not.toContain(sensitive);
      }
    } finally {
      await app.close();
    }
  });

  it('exports a model child with usage, without the prompts, history, evidence or answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(JSON.stringify({ answer: marker }))),
    );
    expect(await generate()).toEqual({ answer: marker });
    await flushTracing();
    const spans = exporter.getFinishedSpans();
    expect(processorOptions).toMatchObject({
      baseUrl: 'http://127.0.0.1:3000',
      mediaUploadEnabled: false,
    });
    const parent = spans.find((s) => s.name === 'agent.run')!;
    const child = spans.find((s) => s.name === 'model.example')!;
    expect(spans).toHaveLength(2);
    expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    expect(child.attributes['langfuse.observation.model.name']).toBe('fixture-model');
    expect(JSON.parse(String(child.attributes['langfuse.observation.usage_details']))).toEqual({
      input: 5,
      output: 3,
      total: 8,
    });
    const exported = JSON.stringify(spans.map((s) => [s.name, s.attributes, s.status, s.events]));
    for (const secret of [marker, 'test-model-key-only', 'test-secret-key-only']) {
      expect(exported).not.toContain(secret);
    }
  });

  it('links task attempts across leases and attributes retries, tool counts and token usage to the correct root', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: { message: marker } }, { status: 503 }))
        .mockResolvedValueOnce(response(JSON.stringify({ answer: 'ok' }))),
    );
    const model = createStructuredModel({
      DEEPSEEK_API_KEY: 'test-model-key-only',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:3102',
    });
    const signal = new AbortController().signal;
    const reserve = vi.fn(async () => true);
    const owner = { kind: 'chat' as const, runId: root.runId, taskId: 'B' };
    const task = { ...root, taskId: 'B', parentTaskIds: ['A', marker], role: 'policy', attempt: 2 };
    await traceRun('agent.run', root, async () => {});
    await traceRun('agent.task', task, async () => {
      const tool = defineTool({
        name: 'get_policy_context',
        roles: ['policy'],
        inputSchema: z.string(),
        outputSchema: z.number(),
        execute: async () => 0,
      });
      const runtime = onlineRuntime(
        'policy',
        { signal, runtime: { owner, reserve } },
        owner,
        z.unknown(),
        [tool],
      );
      await runtime.call('get_policy_context', marker);
      return runtime
        .wrapModel(model)
        .generate('example', z.object({ answer: z.string() }), marker, {}, signal);
    });
    await flushTracing();
    const spans = exporter.getFinishedSpans();
    expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(
      new Set([runTraceId(root.sessionId, root.runId)]),
    );
    const parent = spans.find((s) => s.name === 'agent.task')!;
    const metadata = JSON.stringify(parent.attributes);
    expect(metadata).toContain('parentTaskIds');
    expect(metadata).toContain('policy');
    for (const [field, value] of Object.entries({
      toolCalls: 1,
      modelCalls: 2,
      retries: 1,
      errors: 1,
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
    })) {
      const key = Object.keys(parent.attributes).find((k) => k.endsWith('.' + field));
      expect(key, metadata).toBeDefined();
      expect(String(parent.attributes[key!])).toBe(String(value));
    }
    expect(spans.filter((s) => s.name === 'runtime.policy.example')).toHaveLength(2);
    expect(JSON.stringify(spans.map((s) => s.attributes))).not.toContain(marker);
    expect(reserve.mock.calls).toEqual([['tool'], ['model'], ['model']]);
  });
  it('reserves fast retrieval, reranking and generation independently under the parent lease', async () => {
    const signal = new AbortController().signal;
    const reserve = vi.fn(async () => true);
    const options = {
      signal,
      runtime: { owner: { kind: 'planning' as const, runId: root.runId }, reserve },
    };
    const model = supervisorModel(
      {
        async generate(_name, schema) {
          return schema.parse({ answer: '预展是供查看拍品的活动。', citationIds: ['1'] });
        },
      },
      options,
    );
    const retriever = {
      retrieve: vi.fn(async () => [
        {
          id: '1',
          documentId: '1',
          url: null,
          title: '预展',
          version: '1',
          text: '预展是供查看拍品的活动。',
          excerpt: '预展是供查看拍品的活动。',
          score: 1,
        },
      ]),
    };
    const reranker = { rank: vi.fn(async () => [{ index: 0, score: 1 }]) };
    const answer = await answerFastKnowledge('什么是拍卖预展？', model, retriever, signal, {
      runtimeOptions: options,
      reranker,
    });
    expect(answer.sources).toHaveLength(1);
    expect(reserve.mock.calls).toEqual([['tool'], ['tool'], ['model']]);
    reserve.mockResolvedValueOnce(false);
    await expect(
      answerFastKnowledge('什么是拍卖预展？', model, retriever, signal, {
        runtimeOptions: options,
        reranker,
      }),
    ).resolves.toMatchObject({ feedback: 'feedback' });
    expect(retriever.retrieve).toHaveBeenCalledOnce();
    expect(reranker.rank).toHaveBeenCalledOnce();
  });
  it('does not start a delayed host tool or an unreserved form model after cancellation or budget denial', async () => {
    const controller = new AbortController();
    const options = {
      signal: controller.signal,
      runtime: {
        owner: { kind: 'planning' as const, runId: root.runId },
        reserve: vi.fn(async () => false),
      },
    };
    const generate = vi.fn();
    await expect(
      supervisorModel({ generate }, options).generate(
        'consultation_fields',
        z.unknown(),
        '',
        {},
        options.signal,
      ),
    ).rejects.toMatchObject({ code: 'TOOL_BUDGET' });
    expect(generate).not.toHaveBeenCalled();
    const run = vi.fn(async () => true);
    options.runtime.reserve.mockImplementationOnce(async () => {
      controller.abort();
      return true;
    });
    await expect(meteredTool(options, 'reviewed_faq', options.signal, run)).rejects.toMatchObject({
      code: 'RUN_CANCELLED',
    });
    expect(run).not.toHaveBeenCalled();
  });
  it.each(['invalid JSON', JSON.stringify({ wrong: marker })])(
    'records exactly one failed generation when output cannot be parsed or validated',
    async (content) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response(content)),
      );
      await expect(generate()).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
      await flushTracing();
      const generations = exporter.getFinishedSpans().filter((s) => s.name === 'model.example');
      expect(generations).toHaveLength(1);
      expect(generations[0]!.attributes['langfuse.observation.level']).toBe('ERROR');
      expect(generations[0]!.attributes['langfuse.observation.status_message']).toBe(
        'MODEL_OUTPUT',
      );
    },
  );

  it('retains a transient failure and its successful retry without the upstream error body', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ error: { message: marker } }, { status: 503 }))
        .mockResolvedValueOnce(response(JSON.stringify({ answer: 'ok' }))),
    );
    expect(await generate()).toEqual({ answer: 'ok' });
    await flushTracing();
    const generations = exporter.getFinishedSpans().filter((s) => s.name === 'model.example');
    expect(generations).toHaveLength(2);
    expect(
      generations.filter((s) => s.attributes['langfuse.observation.level'] === 'ERROR'),
    ).toHaveLength(1);
    expect(
      JSON.stringify(generations.map((s) => [s.attributes, s.status, s.events])),
    ).not.toContain(marker);
  });

  it('propagates the original workflow error without exporting its message or third-party spans', async () => {
    const failure = new Error(marker);
    await expect(
      traceRun('agent.run', root, async () => {
        trace
          .getTracer('other-instrumentation')
          .startSpan('external')
          .setAttribute('gen_ai.prompt', marker)
          .end();
        throw failure;
      }),
    ).rejects.toBe(failure);
    await flushTracing();
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual(['agent.run']);
    expect(spans[0]!.attributes['langfuse.observation.level']).toBe('ERROR');
    expect(
      JSON.stringify([spans[0]!.attributes, spans[0]!.status, spans[0]!.events]),
    ).not.toContain(marker);
  });

  it.each([
    { event: 'run.timeout', timeoutMs: 15, heartbeatMs: 1000, validLease: true },
    { event: 'lease.lost', timeoutMs: 1000, heartbeatMs: 15, validLease: false },
  ])(
    'exports $event under its workflow root',
    async ({ event, timeoutMs, heartbeatMs, validLease }) => {
      const repository: WorkflowRepository = {
        claim: vi
          .fn()
          .mockResolvedValueOnce({
            runId: root.runId,
            conversationId: root.sessionId,
            attempt: 1,
            graphVersion: 'agent-v2',
            input: marker,
            history: [],
            leaseToken: marker,
          })
          .mockResolvedValue(null),
        heartbeat: vi.fn().mockResolvedValue(validLease),
        detail: vi.fn(),
        list: vi.fn(),
        snapshot: vi.fn(),
        events: vi.fn(),
        cancel: vi.fn(),
        append: vi.fn(),
        complete: vi.fn(),
        fail: vi.fn(),
        close: vi.fn(),
      };
      const engine: AgentEngine = {
        async execute(_input, { signal }) {
          return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(new Error(marker)), { once: true }),
          );
        },
        close: vi.fn(),
      };
      const worker = createWorkflowWorker(repository, engine, { timeoutMs, heartbeatMs });
      worker.start();
      try {
        await vi.waitFor(async () => {
          await flushTracing();
          const spans = exporter.getFinishedSpans();
          const parent = spans.find((span) => span.name === 'agent.run');
          const child = spans.find((span) => span.name === event);
          expect(parent).toBeDefined();
          expect(child).toBeDefined();
          expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
          expect(child?.spanContext().traceId).toBe(parent?.spanContext().traceId);
        });
      } finally {
        await worker.stop();
      }
    },
  );
});
