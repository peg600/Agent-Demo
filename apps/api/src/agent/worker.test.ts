import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createWorkflowWorker } from './worker.js';
import {
  AgentExecutionError,
  NeedsSessionScope,
  type AgentEngine,
  type FormRepository,
  type WorkflowRepository,
} from './ports.js';

function fixture() {
  const claim = {
    runId: randomUUID(),
    conversationId: randomUUID(),
    input: '参拍流程',
    history: [],
    graphVersion: 'agent-v2' as const,
    leaseToken: randomUUID(),
    attempt: 1,
  };
  const repository: WorkflowRepository = {
    detail: vi.fn(),
    list: vi.fn(),
    snapshot: vi.fn(),
    events: vi.fn(),
    cancel: vi.fn(),
    claim: vi.fn().mockResolvedValueOnce(claim).mockResolvedValue(null),
    heartbeat: vi.fn().mockResolvedValue(true),
    append: vi.fn().mockResolvedValue(true),
    complete: vi.fn().mockResolvedValue(true),
    fail: vi.fn().mockResolvedValue(true),
    close: vi.fn(),
  };
  const engine: AgentEngine = {
    execute: vi.fn().mockResolvedValue({ answer: '演示回答', sources: [] }),
    close: vi.fn(),
  };
  return { repository, engine, claim };
}
const waitingEngine: AgentEngine['execute'] = async (_input, { signal }) =>
  new Promise((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });

describe('durable workflow worker without external services', () => {
  it('P8-03 immediately fences a refused dependency request and does not spin on the lease', async () => {
    const { repository, engine, claim } = fixture();
    repository.claim = vi.fn().mockResolvedValue(null);
    repository.claimTask = vi
      .fn()
      .mockResolvedValueOnce({
        ...claim,
        task: { taskId: 'policy', type: 'knowledge', dependsOn: [] },
        dependencies: [],
        checkpointId: randomUUID(),
      })
      .mockResolvedValue(null);
    repository.requestDependency = vi.fn().mockResolvedValue(false);
    repository.failTask = vi.fn().mockResolvedValue(false);
    engine.executeTask = vi.fn().mockRejectedValue(new NeedsSessionScope());
    const worker = createWorkflowWorker(repository, engine, { report: vi.fn() });
    worker.start();
    try {
      await vi.waitFor(() =>
        expect(repository.failTask).toHaveBeenCalledWith(
          claim.runId,
          'policy',
          claim.leaseToken,
          false,
          expect.any(Date),
        ),
      );
    } finally {
      await worker.stop();
    }
    expect(repository.requestDependency).toHaveBeenCalledOnce();
    expect(repository.failTask).toHaveBeenCalledOnce();
    expect(repository.complete).not.toHaveBeenCalled();
  });
  it('leaves the lease recoverable if publishing an already checkpointed result fails', async () => {
    const { repository, engine } = fixture();
    vi.mocked(repository.complete).mockRejectedValue(new Error('temporary storage failure'));
    const report = vi.fn();
    const worker = createWorkflowWorker(repository, engine, { report });
    worker.start();
    await vi.waitFor(() => expect(report).toHaveBeenCalled());
    await worker.stop();
    expect(repository.fail).not.toHaveBeenCalled();
  });
  it('persists a checkpoint interrupt as waiting rather than completing an assistant answer', async () => {
    const { repository, engine, claim } = fixture();
    const waiting = {
      interruptId: 'native-id',
      draftId: randomUUID(),
      draftVersion: 1,
      prompt: '请补充称呼。',
    };
    vi.mocked(engine.execute).mockResolvedValue({ waiting });
    const runtime = { ensure: vi.fn(), read: vi.fn(), update: vi.fn(), submit: vi.fn() };
    const forms: FormRepository = {
      runtime: vi.fn(() => runtime),
      draft: vi.fn(),
      resume: vi.fn(),
      pause: vi.fn().mockResolvedValue(true),
      close: vi.fn(),
    };
    const worker = createWorkflowWorker(repository, engine, { forms });
    worker.start();
    await vi.waitFor(() => expect(forms.pause).toHaveBeenCalledOnce());
    await worker.stop();
    expect(forms.pause).toHaveBeenCalledWith(
      claim.runId,
      claim.leaseToken,
      waiting,
      expect.any(Date),
    );
    expect(engine.execute).toHaveBeenCalledWith(
      expect.objectContaining({ runId: claim.runId }),
      expect.objectContaining({ forms: runtime }),
    );
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });
  it('fences writes, commits once, and stops draining once the queue is empty', async () => {
    const { repository, engine, claim } = fixture();
    const worker = createWorkflowWorker(repository, engine);
    worker.start();
    worker.wake();
    await vi.waitFor(() => expect(repository.complete).toHaveBeenCalledOnce());
    await worker.stop();
    expect(repository.claim).toHaveBeenCalledTimes(2);
    expect(repository.complete).toHaveBeenCalledWith(
      claim.runId,
      claim.leaseToken,
      { answer: '演示回答', sources: [] },
      expect.any(Date),
    );
    expect(repository.append).not.toHaveBeenCalled(); // no uncommitted deltas
    expect(repository.fail).not.toHaveBeenCalled();
  });
  it('does not publish an answer or terminal failure after its lease is lost', async () => {
    const { repository, engine } = fixture();
    vi.mocked(engine.execute).mockImplementation(waitingEngine);
    vi.mocked(repository.heartbeat).mockResolvedValue(false);
    const worker = createWorkflowWorker(repository, engine, { heartbeatMs: 5 });
    worker.start();
    await vi.waitFor(() => expect(repository.heartbeat).toHaveBeenCalled());
    await worker.stop();
    expect(repository.complete).not.toHaveBeenCalled();
    expect(repository.fail).not.toHaveBeenCalled();
  });
  it('reuses the first free slot while another run is waiting and enforces the process limit', async () => {
    const { repository, engine, claim } = fixture();
    const runs = Array.from({ length: 3 }, () => ({
      ...claim,
      runId: randomUUID(),
      leaseToken: randomUUID(),
    }));
    const claimNext = vi.mocked(repository.claim).mockReset();
    for (const run of runs) claimNext.mockResolvedValueOnce(run);
    claimNext.mockResolvedValue(null);
    const finishes = new Map<string, () => void>();
    vi.mocked(engine.execute).mockImplementation(async ({ runId }) => {
      await new Promise<void>((resolve) => finishes.set(runId, resolve));
      return { answer: '已处理', sources: [] };
    });
    const worker = createWorkflowWorker(repository, engine, { concurrency: 2, pollMs: 60_000 });
    try {
      worker.start();
      await vi.waitFor(() => expect(finishes.size).toBe(2));
      worker.wake();
      expect(claimNext).toHaveBeenCalledTimes(2);
      finishes.get(runs[1]!.runId)!();
      await vi.waitFor(() => expect(finishes.has(runs[2]!.runId)).toBe(true));
      expect(repository.complete).toHaveBeenCalledExactlyOnceWith(
        runs[1]!.runId,
        runs[1]!.leaseToken,
        expect.anything(),
        expect.any(Date),
      );
    } finally {
      const stopping = worker.stop();
      for (const finish of finishes.values()) finish();
      await stopping;
    }
    expect(repository.complete).toHaveBeenCalledTimes(3);
    expect(claimNext).toHaveBeenCalledTimes(3);
  });
  it('continues the other lease while one concurrent run loses its heartbeat', async () => {
    const { repository, engine, claim } = fixture();
    const other = { ...claim, runId: randomUUID(), leaseToken: randomUUID() };
    vi.mocked(repository.claim).mockResolvedValueOnce(other);
    vi.mocked(repository.heartbeat).mockImplementation(async (id) => id === other.runId);
    let finish!: () => void;
    vi.mocked(engine.execute).mockImplementation(async (input, options) => {
      if (input.runId === claim.runId) return waitingEngine(input, options);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      options.signal.throwIfAborted();
      return { answer: '已处理', sources: [] };
    });
    const worker = createWorkflowWorker(repository, engine, { concurrency: 2, heartbeatMs: 5 });
    try {
      worker.start();
      await vi.waitFor(() => expect(repository.claim).toHaveBeenCalledTimes(3));
      expect(repository.heartbeat).toHaveBeenCalledWith(
        other.runId,
        other.leaseToken,
        expect.any(Date),
        20,
      );
    } finally {
      const stopping = worker.stop();
      finish?.();
      await stopping;
    }
    expect(repository.fail).not.toHaveBeenCalled();
    expect(repository.complete).toHaveBeenCalledExactlyOnceWith(
      other.runId,
      other.leaseToken,
      expect.anything(),
      expect.any(Date),
    );
  });
  it('drains a burst before the next poll and preserves a wake during an empty claim', async () => {
    const { repository, engine, claim } = fixture();
    const runs = Array.from({ length: 4 }, () => ({ ...claim, runId: randomUUID() }));
    let release!: (value: null) => void;
    const first = new Promise<null>((resolve) => {
      release = resolve;
    });
    const claimNext = vi.mocked(repository.claim).mockReset().mockReturnValueOnce(first);
    for (const run of runs) claimNext.mockResolvedValueOnce(run);
    claimNext.mockResolvedValue(null);
    const worker = createWorkflowWorker(repository, engine, { pollMs: 60_000 });
    try {
      worker.start();
      worker.wake();
      release(null);
      await vi.waitFor(() => expect(repository.complete).toHaveBeenCalledTimes(4));
      expect(vi.mocked(repository.complete).mock.calls.map(([id]) => id)).toEqual(
        runs.map((item) => item.runId),
      );
      expect(claimNext).toHaveBeenCalledTimes(6);
    } finally {
      await worker.stop();
    }
  });
  it('leaves a temporarily unavailable form operation for bounded native replay', async () => {
    const { repository, engine, claim } = fixture();
    Object.assign(claim, {
      resume: {
        requestId: randomUUID(),
        action: 'confirm',
        confirmed: true,
        interruptId: 'saved',
        expectedVersion: 2,
      },
    });
    vi.mocked(engine.execute).mockRejectedValue(new AgentExecutionError('MODEL_UNAVAILABLE'));
    const report = vi.fn();
    const worker = createWorkflowWorker(repository, engine, { report });
    worker.start();
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await worker.stop();
    expect(repository.fail).not.toHaveBeenCalled();
    expect(vi.mocked(engine.execute).mock.calls[0]?.[0].resume).toBe(Reflect.get(claim, 'resume'));
  });
  it('marks timeouts with a fixed safe failure', async () => {
    const { repository, engine } = fixture();
    vi.mocked(engine.execute).mockImplementation(waitingEngine);
    const worker = createWorkflowWorker(repository, engine, { timeoutMs: 5 });
    worker.start();
    await vi.waitFor(() => expect(repository.fail).toHaveBeenCalled());
    await worker.stop();
    expect(vi.mocked(repository.fail).mock.calls[0]?.[2]).toBe('RUN_TIMEOUT');
    expect(repository.complete).not.toHaveBeenCalled();
  });
  it('uses the remaining request budget while still sweeping queued runs during execution', async () => {
    vi.useFakeTimers();
    const { repository, engine, claim } = fixture();
    repository.expireResponses = vi.fn().mockResolvedValue(undefined);
    vi.mocked(engine.execute).mockImplementation(waitingEngine);
    const enqueued = new Date('2026-12-05T06:00:00Z');
    vi.setSystemTime(enqueued.getTime() + 14_800);
    Object.assign(claim, { responseDeadlineAt: new Date(enqueued.getTime() + 15_000) });
    const worker = createWorkflowWorker(repository, engine, { pollMs: 50 });
    try {
      worker.start();
      await vi.advanceTimersByTimeAsync(199);
      expect(engine.execute).toHaveBeenCalledOnce();
      expect(repository.claim).toHaveBeenCalledExactlyOnceWith(
        new Date(enqueued.getTime() + 14_800),
        20,
      );
      expect(repository.expireResponses).toHaveBeenCalledTimes(4);
      expect(repository.fail).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(repository.fail).toHaveBeenCalledExactlyOnceWith(
        claim.runId,
        claim.leaseToken,
        'RUN_TIMEOUT',
        expect.any(String),
        new Date(enqueued.getTime() + 15_000),
      );
      expect(repository.complete).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });
  it('leaves a timed-out form resume recoverable instead of cancelling a potentially committed write', async () => {
    const { repository, engine, claim } = fixture();
    Object.assign(claim, {
      responseDeadlineAt: new Date(0),
      resume: {
        action: 'confirm',
        confirmed: true,
        expectedVersion: 1,
        interruptId: 'saved',
        requestId: randomUUID(),
      },
    });
    const report = vi.fn();
    vi.mocked(engine.execute).mockImplementation(waitingEngine);
    const worker = createWorkflowWorker(repository, engine, { report, timeoutMs: 5 });
    worker.start();
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await worker.stop();
    expect(engine.execute).toHaveBeenCalledOnce();
    expect(repository.fail).not.toHaveBeenCalled();
  });
  it('drains a pending claim on shutdown without abandoning the lease or taking another run', async () => {
    const { repository, engine, claim } = fixture();
    let finishClaim!: (run: typeof claim) => void;
    vi.mocked(repository.claim)
      .mockReset()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishClaim = resolve;
        }),
      );
    const worker = createWorkflowWorker(repository, engine);
    worker.start();
    const stopping = worker.stop();
    finishClaim(claim);
    await stopping;
    expect(engine.execute).toHaveBeenCalledOnce();
    expect(vi.mocked(engine.execute).mock.calls[0]?.[1].signal.aborted).toBe(false);
    expect(repository.claim).toHaveBeenCalledOnce();
    expect(repository.fail).not.toHaveBeenCalled();
    expect(repository.complete).toHaveBeenCalledOnce();
  });
  it('keeps renewing an active lease until the running answer finishes during shutdown', async () => {
    const { repository, engine } = fixture();
    let finish!: () => void;
    vi.mocked(engine.execute).mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { answer: '已处理', sources: [] };
    });
    const worker = createWorkflowWorker(repository, engine, { heartbeatMs: 5 });
    worker.start();
    await vi.waitFor(() => expect(engine.execute).toHaveBeenCalledOnce());
    const stopping = worker.stop();
    vi.mocked(repository.heartbeat).mockClear();
    try {
      await vi.waitFor(() => expect(repository.heartbeat).toHaveBeenCalled());
      expect(vi.mocked(engine.execute).mock.calls[0]?.[1].signal.aborted).toBe(false);
    } finally {
      finish();
      await stopping;
    }
    expect(repository.complete).toHaveBeenCalledOnce();
    expect(repository.claim).toHaveBeenCalledOnce();
  });
  it('never persists raw provider errors or unknown error codes', async () => {
    for (const error of [
      new Error('secret postgres://password'),
      new AgentExecutionError('api-key-secret'),
    ]) {
      const { repository, engine } = fixture();
      vi.mocked(engine.execute).mockRejectedValue(error);
      const worker = createWorkflowWorker(repository, engine);
      worker.start();
      await vi.waitFor(() => expect(repository.fail).toHaveBeenCalled());
      await worker.stop();
      const args = vi.mocked(repository.fail).mock.calls[0]!;
      expect(args[2]).toBe('RUN_FAILED');
      expect(args[3]).not.toMatch(/secret|password|postgres/);
    }
  });
});
