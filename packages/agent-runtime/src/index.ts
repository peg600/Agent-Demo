import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export type AgentRole = 'supervisor' | 'auction' | 'policy' | 'ingestion';
export type ExecutionOwner =
  | { kind: 'planning'; runId: string }
  | { kind: 'chat'; runId: string; taskId: string }
  | { kind: 'ingestion'; jobId: string; itemId?: string; stepId: string };
export type CallKind = 'model' | 'tool';
export type RuntimeErrorCode =
  | 'TOOL_FORBIDDEN'
  | 'INVALID_INPUT'
  | 'INVALID_OUTPUT'
  | 'BUDGET_EXHAUSTED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'DUPLICATE_CALL'
  | 'ROUND_LIMIT'
  | 'OWNER_MISMATCH';
export class RuntimeError extends Error {
  constructor(readonly code: RuntimeErrorCode) {
    super(code);
  }
}
export type RuntimeObservation = {
  owner: ExecutionOwner;
  agent: AgentRole;
  promptVersion: string;
  kind: CallKind;
  name: string;
  attempt: number;
  durationMs: number;
  status: 'ok' | 'error' | RuntimeErrorCode;
};
export type AgentDefinition<R = unknown> = {
  name: AgentRole;
  promptVersion: string;
  allowedTools: readonly string[];
  resultSchema: z.ZodType<R>;
  limits: { maxRounds: number; maxToolCalls: number; timeoutMs: number };
};
export type ExecutionContext = {
  owner: ExecutionOwner;
  deadlineAt: number;
  signal: AbortSignal;
  allowedTools: readonly string[];
  // The host atomically checks the lease and reserves one actual attempt.
  reserve(kind: CallKind): Promise<boolean>;
  /** A host-controlled revision, never a model-provided reason for repeating a call. */
  evidenceVersion?(): string;
  observe?(event: RuntimeObservation): void | Promise<void>;
};
export type AgentTool<I = unknown, O = unknown, N extends string = string> = {
  name: N;
  roles: readonly AgentRole[];
  inputSchema: z.ZodType<I>;
  outputSchema: z.ZodType<O>;
  execute(input: I, context: ExecutionContext): Promise<O>;
};
export function defineTool<const N extends string, I, O>(tool: AgentTool<I, O, N>) {
  return Object.freeze({ ...tool, roles: Object.freeze([...tool.roles]) });
}

export interface StructuredModel {
  generate<T>(
    name: string,
    schema: z.ZodType<T>,
    system: string,
    input: unknown,
    signal: AbortSignal,
    options?: { maxOutputTokens?: number; retryTransient?: boolean },
  ): Promise<T>;
}
type Retryable = (error: unknown) => boolean;
const transient: Retryable = (error) =>
  error instanceof Error && 'retryable' in error && error.retryable === true;

function validate<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: 'INVALID_INPUT' | 'INVALID_OUTPUT',
) {
  const result = schema.safeParse(value);
  if (!result.success) throw new RuntimeError(code);
  return result.data;
}

/** One invocation per planning run, chat task or offline step. No process-global budgets. */
export function createAgentRuntime<R, const Tools extends readonly AgentTool[]>(
  definition: AgentDefinition<R>,
  context: ExecutionContext,
  tools: Tools,
) {
  const { name: agent, promptVersion, resultSchema } = definition;
  const { maxRounds, maxToolCalls, timeoutMs } = definition.limits;
  const { signal, deadlineAt } = context;
  const owner = Object.freeze({ ...context.owner });
  if (
    (agent === 'ingestion') !== (owner.kind === 'ingestion') ||
    (owner.kind === 'planning' && agent !== 'supervisor')
  )
    throw new RuntimeError('OWNER_MISMATCH');
  if (
    !Number.isSafeInteger(maxRounds) ||
    maxRounds < 1 ||
    !Number.isSafeInteger(maxToolCalls) ||
    maxToolCalls < 0 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647 ||
    !Number.isFinite(deadlineAt)
  )
    throw new RuntimeError('INVALID_INPUT');

  const registry = new Map<string, AgentTool>();
  for (const tool of tools) {
    if (
      !tool.roles.includes(agent) ||
      !definition.allowedTools.includes(tool.name) ||
      !context.allowedTools.includes(tool.name)
    )
      continue;
    if (registry.has(tool.name)) throw new RuntimeError('INVALID_INPUT');
    registry.set(tool.name, defineTool(tool));
  }
  const allowedTools = Object.freeze([...registry.keys()]);
  let toolCalls = 0;

  async function attempt<T>(
    kind: CallKind,
    name: string,
    number: number,
    caller: AbortSignal,
    execute: (active: AbortSignal, end: number) => Promise<T>,
  ): Promise<T> {
    const start = Date.now();
    const end = Math.min(deadlineAt, start + timeoutMs);
    const timeout = new AbortController();
    const active = AbortSignal.any([signal, caller, timeout.signal]);
    const check = () => {
      if (signal.aborted || caller.aborted) throw new RuntimeError('CANCELLED');
      if (timeout.signal.aborted || Date.now() >= end) throw new RuntimeError('TIMEOUT');
    };
    check();
    const timer = setTimeout(() => timeout.abort(), end - start);
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(new RuntimeError(timeout.signal.aborted ? 'TIMEOUT' : 'CANCELLED'));
      active.addEventListener('abort', stop, { once: true });
    });
    let status: RuntimeObservation['status'] = 'ok';
    try {
      if (kind === 'tool' && ++toolCalls > maxToolCalls) throw new RuntimeError('BUDGET_EXHAUSTED');
      const reserved = await Promise.race([context.reserve(kind), stopped]);
      check();
      if (!reserved) throw new RuntimeError('BUDGET_EXHAUSTED');
      const value = await Promise.race([execute(active, end), stopped]);
      check();
      return value;
    } catch (error) {
      status = error instanceof RuntimeError ? error.code : 'error';
      throw error;
    } finally {
      clearTimeout(timer);
      active.removeEventListener('abort', stop);
      const event = {
        owner,
        agent,
        promptVersion,
        kind,
        name,
        attempt: number,
        durationMs: Date.now() - start,
        status,
      };
      // Telemetry is best effort. No payloads or exception messages leave this layer.
      void Promise.resolve()
        .then(() => context.observe?.(event))
        .catch(() => {});
    }
  }

  type Tool = Tools[number];
  function call<N extends Tool['name']>(
    name: N,
    input: unknown,
  ): Promise<z.output<Extract<Tool, { name: N }>['outputSchema']>>;
  async function call(name: string, input: unknown) {
    const tool = registry.get(name);
    if (!tool) throw new RuntimeError('TOOL_FORBIDDEN');
    const args = validate(tool.inputSchema, input, 'INVALID_INPUT');
    return attempt('tool', tool.name, 1, signal, async (active, end) => {
      const output = await tool.execute(args, {
        ...context,
        owner,
        allowedTools,
        signal: active,
        deadlineAt: end,
      });
      return validate(tool.outputSchema, output, 'INVALID_OUTPUT');
    });
  }

  function wrapModel(model: StructuredModel, retryable: Retryable = transient): StructuredModel {
    return {
      async generate(name, schema, system, input, caller, options) {
        const invoke = (number: number) =>
          attempt('model', name, number, caller, (active) =>
            model.generate(name, schema, system, input, active, {
              ...options,
              retryTransient: false,
            }),
          );
        try {
          return await invoke(1);
        } catch (error) {
          if (
            options?.retryTransient === false ||
            error instanceof RuntimeError ||
            !retryable(error)
          )
            throw error;
          if (deadlineAt - Date.now() <= 250) throw error;
          try {
            await delay(250, undefined, { signal: AbortSignal.any([signal, caller]) });
          } catch {
            throw new RuntimeError('CANCELLED');
          }
          return invoke(2);
        }
      },
    };
  }

  // A domain graph may use this small loop for a strategy choice. Direct calls
  // above never invoke a model. The host interprets help requests and owns the DAG.
  async function run(
    model: StructuredModel,
    system: string,
    input: unknown,
    retryable?: Retryable,
  ) {
    const choices = z.union([
      z.strictObject({ type: z.literal('finish'), result: resultSchema }),
      z.strictObject({
        type: z.literal('request_help'),
        reason: z.string().trim().min(1).max(500),
      }),
      ...[...registry.values()].map((tool) =>
        z.strictObject({
          type: z.literal('call_tool'),
          name: z.literal(tool.name),
          input: tool.inputSchema,
        }),
      ),
    ]);
    const guarded = wrapModel(model, retryable);
    const history: { name: string; input: unknown; output: unknown }[] = [];
    const revisions: string[] = [];
    for (let round = 0; round < maxRounds; round++) {
      const raw = await guarded.generate(
        'agent_decision',
        choices,
        system,
        { input, history },
        signal,
      );
      const decision = validate(choices, raw, 'INVALID_OUTPUT');
      if (decision.type !== 'call_tool') return decision;
      const revision = context.evidenceVersion?.() ?? '';
      if (
        history.some(
          (past, i) =>
            revisions[i] === revision &&
            past.name === decision.name &&
            isDeepStrictEqual(past.input, decision.input),
        )
      )
        throw new RuntimeError('DUPLICATE_CALL');
      const output = await call(decision.name, decision.input);
      revisions.push(revision);
      history.push({ name: decision.name, input: decision.input, output });
    }
    throw new RuntimeError('ROUND_LIMIT');
  }

  return { call, wrapModel, run };
}
