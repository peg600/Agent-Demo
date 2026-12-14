/**
 * Langfuse tracing adapter.
 *
 * The agent engine must never depend on Langfuse being reachable: when tracing is
 * disabled (default) or the SDK fails to load, every helper degrades to a no-op and
 * business behavior is unchanged. Exports are batched by the SDK; `flushTracing` is
 * called on shutdown so a process exit does not drop the last traces.
 *
 * Data policy:
 * - `LANGFUSE_ENABLED=true` plus public/secret keys turn tracing on.
 * - Workflow spans contain operational metadata only. Keep user and provider
 *   content out of input, output and error status, including OTel exceptions.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { RuntimeObservation } from '@gard/agent-runtime';
import type { LangfuseAgent, LangfuseSpan } from '@langfuse/tracing';

type TracingModule = typeof import('@langfuse/tracing');

export type TraceLevel = 'DEBUG' | 'DEFAULT' | 'WARNING' | 'ERROR';

type TraceAttributes = {
  metadata?: Record<
    string,
    | number
    | boolean
    | RuntimeObservation['kind']
    | RuntimeObservation['agent']
    | RuntimeObservation['status']
  >;
  level?: TraceLevel;
  statusMessage?: 'MODEL_OUTPUT' | 'MODEL_UNAVAILABLE' | 'RUN_CANCELLED' | 'TOOL_TIMEOUT';
  model?: string;
  usageDetails?: { input: number; output: number; total: number };
};

export type OperationKind = 'span' | 'generation' | 'tool' | 'retriever' | 'chain';

const taskId = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/u;
const domainRoles = new Set([
  'supervisor',
  'auction',
  'policy',
  'consultation',
  'clarify',
  'synthesis',
]);
type Totals = {
  toolCalls: number;
  modelCalls: number;
  retries: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};
// Runs can be claimed by independent processes. Stable trace IDs allow each
// lease to open a distinct root span without inventing a remote parent span.
const executionContext = new AsyncLocalStorage<{ traceId: string; totals: Totals }>();
export function runTraceId(sessionId: string, runId: string) {
  return createHash('sha256')
    .update(JSON.stringify(['gard.run.v1', sessionId, runId]))
    .digest('hex')
    .slice(0, 32);
}

let moduleRef: TracingModule | undefined;
let processor: { forceFlush(): Promise<void> } | undefined;
let provider: { register(): void; shutdown(): Promise<void> } | undefined;
let starting: Promise<void> | undefined;
let started = false;

const SENSITIVE_KEYS = new Set([
  'authorization',
  'contact',
  'cookie',
  'email',
  'name',
  'password',
  'phone',
  'secret',
  'token',
]);

export function tracingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.LANGFUSE_ENABLED === 'true' && Boolean(env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY)
  );
}

async function start(): Promise<void> {
  if (started) return;
  if (starting) {
    await starting;
    return;
  }
  starting = (async () => {
    const env = process.env;
    if (env.LANGFUSE_ENABLED !== 'true') return;
    const publicKey = env.LANGFUSE_PUBLIC_KEY;
    const secretKey = env.LANGFUSE_SECRET_KEY;
    if (!publicKey || !secretKey) return;
    const [
      { LangfuseSpanProcessor, isLangfuseSpan },
      { NodeTracerProvider, RandomIdGenerator },
      tracing,
    ] = await Promise.all([
      import('@langfuse/otel'),
      import('@opentelemetry/sdk-trace-node'),
      import('@langfuse/tracing'),
    ]);
    const spanProcessor = new LangfuseSpanProcessor({
      publicKey,
      secretKey,
      baseUrl: (env.LANGFUSE_BASE_URL?.trim() || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
      mediaUploadEnabled: false,
      ...(env.LANGFUSE_ENVIRONMENT ? { environment: env.LANGFUSE_ENVIRONMENT } : {}),
      shouldExportSpan: ({ otelSpan }) => isLangfuseSpan(otelSpan),
      mask: ({ data }: { data: unknown }) => redact(data),
    });
    const random = new RandomIdGenerator();
    const tracerProvider = new NodeTracerProvider({
      spanProcessors: [spanProcessor],
      idGenerator: {
        generateTraceId: () => executionContext.getStore()?.traceId ?? random.generateTraceId(),
        generateSpanId: () => random.generateSpanId(),
      },
    });
    tracerProvider.register();
    processor = spanProcessor;
    provider = tracerProvider;
    moduleRef = tracing;
  })()
    .catch(() => {
      moduleRef = undefined;
      processor = undefined;
      provider = undefined;
    })
    .finally(() => {
      started = true;
      starting = undefined;
    });
  await starting;
}

export function traceRun<T>(
  name: string,
  options: {
    sessionId: string;
    runId: string;
    taskExecutionId?: string;
    taskId?: string;
    parentTaskIds?: string[];
    role?: string;
    graphVersion: 'qa-v1' | 'agent-v2';
    executionMode?: 'standard' | 'read_only';
    attempt: number;
    resumed: boolean;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const { sessionId, runId, graphVersion, executionMode, attempt, resumed } = options;
  const traceId = runTraceId(sessionId, runId);
  const totals: Totals = {
    toolCalls: 0,
    modelCalls: 0,
    retries: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  const startedAt = Date.now();
  const summary = () => ({ ...totals, durationMs: Math.max(0, Date.now() - startedAt) });
  return executionContext.run({ traceId, totals }, () =>
    traceExecution(name, sessionId, 'agent', fn, {
      resultMetadata: summary,
      failureMetadata: summary,
      tags: [graphVersion],
      metadata: {
        runId,
        graphVersion,
        role: options.role && domainRoles.has(options.role) ? options.role : 'supervisor',
        ...(options.taskId && taskId.test(options.taskId) && { taskId: options.taskId }),
        ...(options.parentTaskIds && {
          parentTaskIds: options.parentTaskIds.filter((id) => taskId.test(id)).slice(0, 5),
        }),
        ...(options.taskExecutionId && { taskExecutionId: options.taskExecutionId }),
        ...(executionMode && { executionMode }),
        attempt,
        resumed,
      },
      errorStatus: 'RUN_FAILED',
    }),
  );
}

/** Only start this trace after the visitor's conversation ownership has been verified. */
export function traceMessage<T extends { runId: string | null; duplicate: boolean }>(
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return traceExecution('api.message', sessionId, 'span', fn, {
    resultMetadata: ({ runId, duplicate }) => ({
      runId,
      duplicate,
      ...(runId && { runTraceId: runTraceId(sessionId, runId) }),
    }),
    errorStatus: 'MESSAGE_FAILED',
  });
}

async function traceExecution<T>(
  name: string,
  sessionId: string,
  asType: 'agent' | 'span',
  fn: () => Promise<T>,
  options: {
    tags?: string[];
    metadata?: Record<string, unknown>;
    resultMetadata?: (value: T) => Record<string, unknown>;
    failureMetadata?: () => Record<string, unknown>;
    errorStatus: 'RUN_FAILED' | 'MESSAGE_FAILED';
  },
): Promise<T> {
  await start();
  const tracing = moduleRef;
  if (!tracing) return fn();
  // Keep the business promise if the SDK fails after invoking the callback.
  let execution: Promise<T> | undefined;
  const observe = async (root: LangfuseAgent | LangfuseSpan) => {
    if (options.metadata) root.update({ metadata: options.metadata });
    execution = Promise.resolve().then(fn);
    try {
      const result = await execution;
      if (options.resultMetadata)
        root.update({
          metadata: { ...options.metadata, ...options.resultMetadata(result), status: 'ok' },
        });
    } catch {
      // An exception escaping the SDK callback puts its raw message in OTel status.
      root.update({
        level: 'ERROR',
        statusMessage: options.errorStatus,
        ...(options.failureMetadata && {
          metadata: { ...options.metadata, ...options.failureMetadata(), status: 'error' },
        }),
      });
    }
  };
  await Promise.resolve()
    .then(() =>
      tracing.propagateAttributes(
        {
          traceName: name,
          sessionId,
          ...(options.tags && { tags: options.tags }),
        },
        () =>
          asType === 'agent'
            ? tracing.startActiveObservation(name, observe, { asType: 'agent' })
            : tracing.startActiveObservation(name, observe, { asType: 'span' }),
      ),
    )
    .catch(() => undefined);
  return execution ?? fn();
}

/** Records a completed operation with an explicit start time, so duration stays accurate. */
export async function recordOperation(
  kind: OperationKind,
  name: string,
  startedAt: number,
  attributes: TraceAttributes = {},
): Promise<void> {
  const tracing = moduleRef;
  if (!tracing) return;
  try {
    const totals = executionContext.getStore()?.totals;
    if (totals) {
      if (kind === 'generation') {
        totals.modelCalls++;
        totals.inputTokens += attributes.usageDetails?.input ?? 0;
        totals.outputTokens += attributes.usageDetails?.output ?? 0;
        totals.totalTokens += attributes.usageDetails?.total ?? 0;
      }
      if (
        attributes.metadata?.decision === 'tool' &&
        attributes.metadata.reserved !== false &&
        attributes.metadata.status !== 'BUDGET_EXHAUSTED'
      )
        totals.toolCalls++;
      if (attributes.metadata?.decision === 'model' && Number(attributes.metadata.attempt) > 1)
        totals.retries++;
      if (
        attributes.level === 'ERROR' ||
        (attributes.metadata?.decision === 'tool' && attributes.metadata.success === false)
      )
        totals.errors++;
    }
    const startTime = new Date(startedAt);
    const payload = spanAttributes(attributes);
    switch (kind) {
      case 'generation':
        tracing
          .startObservation(`model.${name}`, payload, { asType: 'generation', startTime })
          .end();
        return;
      case 'tool':
        tracing.startObservation(name, payload, { asType: 'tool', startTime }).end();
        return;
      case 'retriever':
        tracing.startObservation(name, payload, { asType: 'retriever', startTime }).end();
        return;
      case 'chain':
        tracing.startObservation(name, payload, { asType: 'chain', startTime }).end();
        return;
      default:
        tracing.startObservation(name, payload, { asType: 'span', startTime }).end();
    }
  } catch {
    // Observability must never break the request path.
  }
}

export async function traceEvent(
  name: 'lease.lost' | 'run.timeout',
  attributes: { level: 'WARNING'; metadata: { runId: string; attempt: number } },
): Promise<void> {
  const tracing = moduleRef;
  if (!tracing) return;
  try {
    tracing.startObservation(name, attributes, { asType: 'event' });
  } catch {
    // ignore
  }
}

export async function flushTracing(): Promise<void> {
  try {
    await processor?.forceFlush();
  } catch {
    // ignore export failures
  }
}

export async function shutdownTracing(): Promise<void> {
  try {
    await provider?.shutdown();
  } catch {
    // ignore
  }
  moduleRef = undefined;
  processor = undefined;
  provider = undefined;
}

function spanAttributes(attributes: TraceAttributes) {
  return {
    ...(attributes.metadata !== undefined ? { metadata: attributes.metadata } : {}),
    ...(attributes.level !== undefined ? { level: attributes.level } : {}),
    ...(attributes.statusMessage !== undefined ? { statusMessage: attributes.statusMessage } : {}),
    ...(attributes.model !== undefined ? { model: attributes.model } : {}),
    ...(attributes.usageDetails !== undefined ? { usageDetails: attributes.usageDetails } : {}),
  };
}

/**
 * Masks before export rather than at call sites: the SDK applies this to span
 * input/output and to each metadata value, including values nested in objects.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[redacted]' : redact(item, depth + 1);
    }
    return result;
  }
  return value;
}

function redactText(text: string): string {
  return text
    .replace(/\b1[3-9]\d{9}\b/g, '[phone]')
    .replace(/\b\d{17}[\dXx]\b/g, '[id-number]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .slice(0, 4000);
}
