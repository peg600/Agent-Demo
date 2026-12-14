import {
  createAgentRuntime,
  RuntimeError,
  type AgentTool,
  type ExecutionOwner,
} from '@gard/agent-runtime';
import { z } from 'zod';
import { NeedsSessionScope, type RuntimeOptions } from './ports.js';
import { AgentError } from './errors.js';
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
  policy: ['search_policies', 'search_scoped_policies', 'get_policy_context'],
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
          metadata: { attempt: event.attempt, success: event.status === 'ok' },
          ...(event.status !== 'ok' && { level: 'WARNING' as const }),
        }),
    },
    tools,
  );
}

export function runtimeFailure(error: unknown): never {
  if (error instanceof Error && error.cause instanceof NeedsSessionScope) throw error.cause;
  if (!(error instanceof RuntimeError)) throw error;
  if (error.code === 'TIMEOUT') throw new AgentError('TOOL_TIMEOUT', '本次查询已超时。', true);
  if (error.code === 'CANCELLED') throw new AgentError('RUN_CANCELLED', '本次查询已停止。');
  if (error.code === 'BUDGET_EXHAUSTED') throw new AgentError('TOOL_BUDGET', '运行额度不足。');
  throw new AgentError('INVALID_PLAN', '无法验证本次工具调用。');
}
