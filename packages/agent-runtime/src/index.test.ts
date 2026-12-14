import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createAgentRuntime,
  defineTool,
  type AgentDefinition,
  type AgentTool,
  type ExecutionContext,
  type StructuredModel,
} from './index.js';

const definition = {
  name: 'auction',
  allowedTools: ['lookup', 'publish'],
  promptVersion: 'test',
  limits: { maxRounds: 3, maxToolCalls: 2, timeoutMs: 3000 },
  resultSchema: z.strictObject({ answer: z.string() }),
} satisfies AgentDefinition;
const scope = { id: 'session' };
const lookup = defineTool({
  name: 'lookup',
  roles: ['auction'],
  inputSchema: z.strictObject({ id: z.string().trim().min(1) }),
  outputSchema: z.strictObject({ title: z.string().min(1) }),
  async execute(input) {
    return { title: input.id };
  },
});

function context(changes: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    signal: new AbortController().signal,
    owner: { kind: 'chat', runId: 'run', taskId: 'A' },
    deadlineAt: Date.now() + 15000,
    allowedTools: ['lookup', 'publish'],
    reserve: async () => true,
    ...changes,
  };
}
function modelReturning(...values: unknown[]): StructuredModel {
  return {
    async generate(_name, schema) {
      const value = values.shift();
      if (value instanceof Error) throw value;
      return schema.parse(value);
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('task-scoped execution', () => {
  it('combines the role, definition, registry and host grants before charging any attempt', async () => {
    const reserve = vi.fn(async () => true);
    const publish = defineTool({ ...lookup, name: 'publish', roles: ['ingestion'] });
    const runtime = createAgentRuntime(definition, context({ reserve }), [lookup, publish]);
    await expect(runtime.call('publish', scope)).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
    await expect(runtime.call('lookup', { ...scope, extra: true })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    const tools: AgentTool[] = [];
    const missing = createAgentRuntime(definition, context({ reserve }), tools);
    await expect(missing.call('lookup', scope)).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
    const deniedByHost = createAgentRuntime(definition, context({ reserve, allowedTools: [] }), [
      lookup,
    ]);
    const deniedByAgent = createAgentRuntime(
      { ...definition, allowedTools: [] },
      context({ reserve }),
      [lookup],
    );
    for (const denied of [deniedByHost, deniedByAgent])
      await expect(denied.call('lookup', scope)).rejects.toMatchObject({ code: 'TOOL_FORBIDDEN' });
    expect(reserve).not.toHaveBeenCalled();
    const response = await runtime.call('lookup', { id: ' session ' });
    expectTypeOf(response).toEqualTypeOf<{ title: string }>();
    expect(response).toEqual({ title: 'session' });
    expect(reserve.mock.calls).toEqual([['tool']]);
  });

  it('binds planning and ingestion to their respective owners and rejects ambiguous registrations', () => {
    const planning = context({ owner: { kind: 'planning', runId: 'run' } });
    const offline = context({ owner: { kind: 'ingestion', jobId: 'job', stepId: 'step' } });
    expect(() => createAgentRuntime(definition, planning, [])).toThrow('OWNER_MISMATCH');
    expect(() => createAgentRuntime(definition, offline, [])).toThrow('OWNER_MISMATCH');
    expect(() => createAgentRuntime({ ...definition, name: 'ingestion' }, context(), [])).toThrow(
      'OWNER_MISMATCH',
    );
    expect(() =>
      createAgentRuntime({ ...definition, name: 'supervisor' }, planning, []),
    ).not.toThrow();
    expect(() =>
      createAgentRuntime({ ...definition, name: 'ingestion' }, offline, []),
    ).not.toThrow();
    expect(() => createAgentRuntime(definition, context(), [lookup, lookup])).toThrow(
      'INVALID_INPUT',
    );
  });

  it('does not pass invalid output to another step or include inputs in telemetry', async () => {
    const observe = vi.fn(async () => {
      throw new Error('telemetry unavailable');
    });
    const runtime = createAgentRuntime(definition, context({ observe }), [
      { ...lookup, execute: async () => ({ title: '' }) },
    ]);
    await expect(runtime.call('lookup', { id: 'sensitive-contents' })).rejects.toMatchObject({
      code: 'INVALID_OUTPUT',
    });
    expect(observe).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'lookup',
        kind: 'tool',
        status: 'INVALID_OUTPUT',
        attempt: 1,
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toContain('sensitive-contents');
  });

  it('enforces per-task and shared quotas during concurrent calls', async () => {
    let available = 1;
    const reserve = vi.fn(async () => available-- > 0);
    const execute = vi.fn(lookup.execute);
    const limited = { ...definition, limits: { ...definition.limits, maxToolCalls: 1 } };
    const a = createAgentRuntime(limited, context({ reserve }), [{ ...lookup, execute }]);
    const b = createAgentRuntime(
      limited,
      context({ reserve, owner: { kind: 'chat', runId: 'run', taskId: 'B' } }),
      [{ ...lookup, execute }],
    );
    const results = await Promise.allSettled([
      a.call('lookup', scope),
      a.call('lookup', scope),
      b.call('lookup', scope),
    ]);
    expect(results).toMatchObject([
      { status: 'fulfilled' },
      { status: 'rejected', reason: { code: 'BUDGET_EXHAUSTED' } },
      { status: 'rejected', reason: { code: 'BUDGET_EXHAUSTED' } },
    ]);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('cancels a pending reservation without starting the delayed tool', async () => {
    const controller = new AbortController();
    let release!: (granted: boolean) => void;
    const gate = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(lookup.execute);
    const runtime = createAgentRuntime(
      definition,
      context({
        signal: controller.signal,
        reserve: () => gate,
      }),
      [{ ...lookup, execute }],
    );
    const pending = runtime.call('lookup', scope);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    release(true);
    await expect(runtime.call('lookup', scope)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    [10, 20],
    [20, 10],
  ])(
    'uses the earlier of a %ims operation timeout and %ims deadline',
    async (timeoutMs, remaining) => {
      vi.useFakeTimers();
      const execute = vi.fn(async (_input: unknown, ctx: ExecutionContext) => {
        await new Promise<void>(() => {});
        return { title: ctx.signal.aborted ? 'aborted' : 'pending' };
      });
      const runtime = createAgentRuntime(
        { ...definition, limits: { ...definition.limits, timeoutMs } },
        context({ deadlineAt: Date.now() + remaining }),
        [{ ...lookup, execute }],
      );
      const check = expect(runtime.call('lookup', scope)).rejects.toMatchObject({
        code: 'TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(10);
      await check;
      expect(execute.mock.calls[0]![1].signal.aborted).toBe(true);
    },
  );
});

describe('structured model decisions', () => {
  it('reserves each transport attempt and disables inner retries', async () => {
    const reserve = vi.fn(async () => true);
    const model = modelReturning(new Error('retry this'), { answer: 'ok' });
    const generate = vi.spyOn(model, 'generate');
    const ctx = context({ reserve });
    const runtime = createAgentRuntime(definition, ctx, [lookup]);
    const guarded = runtime.wrapModel(model, () => true);
    const result = guarded.generate('test', definition.resultSchema, '', {}, ctx.signal);
    expect(await result).toEqual({ answer: 'ok' });
    expect(reserve.mock.calls).toEqual([['model'], ['model']]);
    expect(generate.mock.calls.map((call) => call[5]?.retryTransient)).toEqual([false, false]);
  });

  it('honors the caller retry opt-out and aborts on caller cancellation', async () => {
    const ctx = context();
    const model = modelReturning(Object.assign(new Error('network'), { retryable: true }));
    const generate = vi.spyOn(model, 'generate');
    const guarded = createAgentRuntime(definition, ctx, []).wrapModel(model);
    await expect(
      guarded.generate('test', z.string(), '', {}, ctx.signal, { retryTransient: false }),
    ).rejects.toThrow('network');
    await expect(
      guarded.generate('test', z.string(), '', {}, AbortSignal.abort()),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(generate).toHaveBeenCalledOnce();
  });

  it('allows one repeated selection only after a host evidence change', async () => {
    let version = 0;
    const ctx = context({ evidenceVersion: () => String(version) });
    const changed = {
      ...lookup,
      execute: async () => {
        version++;
        return { title: 'session' };
      },
    };
    const step = { type: 'call_tool', name: 'lookup', input: scope };
    const finish = { type: 'finish', result: { answer: 'updated' } };
    const runtime = createAgentRuntime(
      { ...definition, limits: { ...definition.limits, maxToolCalls: 2 } },
      ctx,
      [changed],
    );
    await expect(runtime.run(modelReturning(step, step, finish), '', {})).resolves.toEqual(finish);
    expect(version).toBe(2);
  });

  it('uses a bounded decision loop with validated calls, finish and help', async () => {
    const reserve = vi.fn(async () => true);
    const runtime = createAgentRuntime(definition, context({ reserve }), [lookup]);
    const step = { type: 'call_tool', name: 'lookup', input: scope };
    const finish = { type: 'finish', result: { answer: 'success' } };
    const model = modelReturning(step, finish);
    const generate = vi.spyOn(model, 'generate');
    expect(await runtime.run(model, '', {})).toEqual(finish);
    expect(generate.mock.calls[1]![3]).toMatchObject({
      history: [{ name: 'lookup', output: { title: 'session' } }],
    });
    expect(reserve.mock.calls).toEqual([['model'], ['tool'], ['model']]);
    const help = { type: 'request_help', reason: 'ambiguous' };
    expect(await runtime.run(modelReturning(help), '', {})).toEqual(help);
    await expect(runtime.run(modelReturning(step, step), '', {})).rejects.toMatchObject({
      code: 'DUPLICATE_CALL',
    });
    const short = createAgentRuntime(
      { ...definition, limits: { ...definition.limits, maxRounds: 1 } },
      context(),
      [lookup],
    );
    await expect(short.run(modelReturning(step), '', {})).rejects.toMatchObject({
      code: 'ROUND_LIMIT',
    });
  });
});
