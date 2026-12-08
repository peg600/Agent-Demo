import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuctionRepository } from '../repositories/auction-repository.js';
import { ConversationError } from '../repositories/conversation-repository.js';

const state = vi.hoisted(() => ({
  pool: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
  end: vi.fn(),
  executeAgentGraph: vi.fn(),
}));
vi.mock('./form-engine.js', () => ({ executeAgentGraph: state.executeAgentGraph }));
vi.mock('pg', () => ({
  Pool: class {
    constructor(config: unknown) {
      state.pool(config);
    }
    on() {}
    async connect() {
      return { query: state.query, release: state.release };
    }
    async end() {
      await state.end();
    }
  },
}));
import type { FormTask } from './form-planner.js';
import { TaskPlanDispatched } from './ports.js';
import { createAgentEngine } from './engine.js';

const input = {
  runId: 'lock-test-run',
  conversationId: 'lock-test-conversation',
  input: '问题',
  history: [],
};
function fixture(concurrency?: number) {
  state.pool.mockReset();
  state.query.mockReset();
  state.release.mockReset();
  state.end.mockReset();
  state.executeAgentGraph.mockReset();
  vi.stubEnv('CHECKPOINT_DATABASE_URL', 'postgres://test-only.invalid/test');
  vi.stubEnv('DEEPSEEK_API_KEY', 'test-key-never-sent');
  vi.stubEnv('DEEPSEEK_CHAT_MODEL', 'test-model');
  vi.stubEnv('MAX_TASKS_PER_MESSAGE', '5');
  vi.stubEnv('MAX_TOOL_CALLS_PER_RUN', '8');
  vi.stubEnv('TOOL_TIMEOUT_MS', '15000');
  vi.stubEnv('RERANK_MODE', 'none');
  return createAgentEngine({} as AuctionRepository, concurrency);
}
afterEach(() => vi.unstubAllEnvs());

describe('checkpoint advisory lock connection lifecycle (mock driver)', () => {
  it('runs a claimed read task without taking a checkpoint connection and rejects form writes there', async () => {
    const engine = fixture();
    const item: FormTask = {
      taskId: 'read',
      type: 'clarify',
      dependsOn: [],
      question: '请澄清',
      arguments: {
        q: null,
        category: null,
        city: null,
        dateFrom: null,
        dateTo: null,
        status: null,
        recommend: false,
      },
    };
    const options = { signal: new AbortController().signal };
    await expect(engine.executeTask(item, [], options)).resolves.toMatchObject({
      feedback: 'feedback',
    });
    await expect(
      engine.executeTask({ ...item, type: 'consultation' }, [], options),
    ).rejects.toMatchObject({ code: 'INVALID_PLAN' });
    await expect(
      engine.executeTask({ ...item, dependsOn: ['absent'] }, [], options),
    ).rejects.toMatchObject({ code: 'INVALID_PLAN' });
    expect(state.query).not.toHaveBeenCalled();
    await engine.close();
  });

  it('releases the planner lock while preserving the successful dispatch signal', async () => {
    const engine = fixture();
    const dispatched = new TaskPlanDispatched();
    state.executeAgentGraph.mockRejectedValueOnce(dispatched);
    state.query
      .mockResolvedValueOnce({ rows: [{ locked: true }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      engine.execute(input, { signal: new AbortController().signal, emit: async () => {} }),
    ).rejects.toBe(dispatched);
    expect(state.release).toHaveBeenCalledExactlyOnceWith(false);
    await engine.close();
  });

  it.each([
    [undefined, 3],
    [2, 6],
  ])('budgets checkpoint connections for concurrency %s', async (concurrency, max) => {
    const engine = fixture(concurrency);
    state.query.mockRejectedValueOnce(new Error('simulated query failure'));
    await expect(
      engine.execute(input, { signal: new AbortController().signal, emit: async () => {} }),
    ).rejects.toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE' });
    expect(state.pool).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ max, application_name: 'gard-worker-checkpoint' }),
    );
    await engine.close();
  });

  it('classifies trusted form business errors without exposing their raw details', async () => {
    for (const [code, expected] of [
      ['FORM_ALREADY_OPEN', 'FORM_ALREADY_OPEN'],
      ['RUN_LEASE_LOST', 'RUN_CANCELLED'],
      ['FORM_VERSION_CONFLICT', 'INVALID_RESUME'],
    ]) {
      const engine = fixture();
      state.query
        .mockResolvedValueOnce({ rows: [{ locked: true }] })
        .mockResolvedValueOnce({ rows: [{ pg_advisory_unlock: true }] });
      state.executeAgentGraph.mockRejectedValue(
        new ConversationError(409, code!, 'private-contact@example.test'),
      );
      await expect(
        engine.execute(
          { ...input, graphVersion: 'agent-v2' },
          { signal: new AbortController().signal, emit: async () => {} },
        ),
      ).rejects.toMatchObject({
        code: expected,
        message: '表单操作未能完成，请重新读取当前表单。',
      });
      expect(state.release).toHaveBeenCalledWith(false);
      await engine.close();
    }
  });
  it('waits for an in-flight acquire query to settle after abort, then unlocks before release', async () => {
    const engine = fixture();
    let finish!: (result: { rows: { locked: boolean }[] }) => void;
    state.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    state.query.mockResolvedValueOnce({ rows: [{ pg_advisory_unlock: true }] });
    const controller = new AbortController();
    const execution = engine.execute(input, { signal: controller.signal, emit: async () => {} });
    await vi.waitFor(() => expect(state.query).toHaveBeenCalledOnce());
    controller.abort();
    await Promise.resolve();
    await Promise.resolve();
    expect(state.release).not.toHaveBeenCalled();
    finish({ rows: [{ locked: true }] });
    await expect(execution).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
    expect(state.query.mock.calls[1]?.[0]).toContain('pg_advisory_unlock');
    expect(state.release).toHaveBeenCalledWith(false);
    expect(state.query.mock.invocationCallOrder[1]!).toBeLessThan(
      state.release.mock.invocationCallOrder[0]!,
    );
    await engine.close();
  });

  it('destroys a connection when the lock acquisition result is uncertain', async () => {
    const engine = fixture();
    state.query.mockRejectedValueOnce(new Error('simulated query failure'));
    await expect(
      engine.execute(input, { signal: new AbortController().signal, emit: async () => {} }),
    ).rejects.toMatchObject({ code: 'CHECKPOINT_UNAVAILABLE' });
    expect(state.query).toHaveBeenCalledOnce();
    expect(state.release).toHaveBeenCalledWith(true);
    await engine.close();
  });

  it('destroys a connection when unlock fails after an aborted acquisition', async () => {
    const engine = fixture();
    const controller = new AbortController();
    state.query.mockImplementationOnce(async () => {
      controller.abort();
      return { rows: [{ locked: true }] };
    });
    state.query.mockRejectedValueOnce(new Error('simulated unlock failure'));
    await expect(
      engine.execute(input, { signal: controller.signal, emit: async () => {} }),
    ).rejects.toMatchObject({ code: 'RUN_CANCELLED' });
    expect(state.release).toHaveBeenCalledWith(true);
    await engine.close();
  });
});
