import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { trace } from '@opentelemetry/api';
import type { LangfuseSpanProcessorParams } from '@langfuse/otel';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-node';
import { z } from 'zod';
import type { AgentEngine, WorkflowRepository } from '../agent/ports.js';
import { createWorkflowWorker } from '../agent/worker.js';
import { createStructuredModel } from './deepseek.js';
import { flushTracing, shutdownTracing, traceRun } from './tracing.js';

const exporter = new InMemorySpanExporter();
const processorOptions = vi.fn<(options: LangfuseSpanProcessorParams) => void>();
vi.mock('@langfuse/otel', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@langfuse/otel')>();
  return {
    ...sdk,
    LangfuseSpanProcessor: class extends sdk.LangfuseSpanProcessor {
      constructor(options: LangfuseSpanProcessorParams) {
        super({ ...options, exporter });
        processorOptions(options);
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

  it('exports a model child with usage, without the prompts, history, evidence or answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response(JSON.stringify({ answer: marker }))),
    );
    expect(await generate()).toEqual({ answer: marker });
    await flushTracing();
    const spans = exporter.getFinishedSpans();
    expect(processorOptions).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'http://127.0.0.1:3000', mediaUploadEnabled: false }),
    );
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
