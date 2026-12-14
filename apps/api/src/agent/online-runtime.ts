import {
  createAgentRuntime,
  RuntimeError,
  type AgentTool,
  type ExecutionOwner,
} from '@gard/agent-runtime';
import { z } from 'zod';
import { NeedsSessionScope, type RuntimeOptions } from './ports.js';
import { AgentError, bounded, checkAbort } from './errors.js';
import type { StructuredModel } from '@gard/agent-runtime';
import { recordOperation } from '../adapters/tracing.js';

export const perTaskToolLimit = 5;
const permissions = {
  supervisor: [],
  auction: [
    'search_events',
    'search_sessions',
    'get_session_detail',
    'search_lots',
    'get_lot_detail',
    'find_similar_lots',
  ],
  policy: [
    'search_policies',
    'search_scoped_policies',
    'get_policy_context',
    'get_policy_document',
  ],
} as const;
export function onlineRuntime<const Tools extends readonly AgentTool[], R>(
  name: keyof typeof permissions,
  options: RuntimeOptions,
  owner: ExecutionOwner,
  resultSchema: z.ZodType<R>,
  tools: Tools,
) {
  const allowedTools = permissions[name];
  // A pre-dispatch checkpoint runs its remaining reads under the parent lease.
  // Keep the parent's reservation callback but identify the executing task.
  const lease = options.runtime?.owner;
  const executionOwner =
    lease?.kind === 'planning' && owner.kind === 'chat'
      ? { ...owner, runId: lease.runId }
      : (lease ?? owner);
  if (
    owner.kind === 'chat' &&
    executionOwner.kind === 'chat' &&
    owner.taskId !== executionOwner.taskId
  )
    throw new AgentError('INVALID_PLAN', '执行任务与所持租约不一致。');
  let toolOrdinal = 0;
  let modelOrdinal = 0;
  return createAgentRuntime(
    {
      name,
      promptVersion: 'v2',
      allowedTools,
      resultSchema,
      limits: { maxRounds: 3, maxToolCalls: perTaskToolLimit, timeoutMs: 60000 },
    },
    {
      owner: executionOwner,
      signal: options.signal,
      deadlineAt: options.responseDeadlineAt ?? Date.now() + 60000,
      allowedTools,
      reserve: options.runtime?.reserve ?? (async () => true),
      observe: (event) =>
        recordOperation('chain', `runtime.${name}.${event.name}`, Date.now() - event.durationMs, {
          metadata: {
            attempt: event.attempt,
            success: event.status === 'ok',
            durationMs: event.durationMs,
            ordinal: event.kind === 'model' ? ++modelOrdinal : ++toolOrdinal,
            decision: event.kind,
            role: name,
            status: event.status,
          },
          ...(event.status !== 'ok' && { level: 'WARNING' as const }),
        }),
    },
    tools,
  );
}

// Trusted host calls outside a domain graph use the same fenced reservation
// as a registered tool, without granting a supervisor access to its registry.
export async function meteredTool<T>(
  options: RuntimeOptions | undefined,
  name:
    | 'reviewed_faq'
    | 'fast_retrieval'
    | 'cross_encoder'
    | 'retrieval_batch'
    | 'embedding'
    | 'lot_search',
  signal: AbortSignal,
  execute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const active = options ? AbortSignal.any([signal, options.signal]) : signal;
  checkAbort(active);
  const start = Date.now();
  const remaining = (options?.responseDeadlineAt ?? start + 60_000) - start;
  if (remaining <= 0) throw new AgentError('TOOL_TIMEOUT', '服务调用超时。', true);
  let reserved = false;
  let success = false;
  try {
    const value = await bounded(active, remaining, async (s) => {
      if (options?.runtime && !(await options.runtime.reserve('tool')))
        throw new AgentError('TOOL_BUDGET', '运行额度不足。');
      checkAbort(s);
      if (Date.now() >= start + remaining)
        throw new AgentError('TOOL_TIMEOUT', '服务调用超时。', true);
      reserved = true;
      return execute(s);
    });
    success = true;
    return value;
  } finally {
    await recordOperation('tool', 'host.' + name, start, {
      metadata: { success, reserved, durationMs: Date.now() - start, decision: 'tool' },
      ...(!success && { level: 'WARNING' }),
    });
  }
}

export function supervisorModel(model: StructuredModel, options: RuntimeOptions): StructuredModel {
  const wrapped = onlineRuntime(
    'supervisor',
    options,
    { kind: 'planning', runId: 'local' },
    z.unknown(),
    [],
  ).wrapModel(model);
  return {
    generate(name, schema, system, input, signal, limits) {
      return wrapped.generate(name, schema, system, input, signal, limits).catch(runtimeFailure);
    },
  };
}

export function runtimeFailure(error: unknown): never {
  if (error instanceof Error && error.cause instanceof NeedsSessionScope) throw error.cause;
  if (!(error instanceof RuntimeError)) throw error;
  if (error.code === 'TIMEOUT') throw new AgentError('TOOL_TIMEOUT', '本次查询已超时。', true);
  if (error.code === 'CANCELLED') throw new AgentError('RUN_CANCELLED', '本次查询已停止。');
  if (error.code === 'BUDGET_EXHAUSTED') throw new AgentError('TOOL_BUDGET', '运行额度不足。');
  throw new AgentError('INVALID_PLAN', '无法验证本次工具调用。');
}
