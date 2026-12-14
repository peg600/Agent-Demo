import {
  AgentExecutionError,
  TaskPlanDispatched,
  NeedsSessionScope,
  type AgentAnswer,
  type AgentWaiting,
  type ClaimedRun,
  type ClaimedTask,
  executionModeOf,
  type AgentEngine,
  type FormRepository,
  type WorkflowRepository,
} from './ports.js';
import { NeedsDependency, sessionRequest } from './synthesis.js';
import { AgentError } from './errors.js';
import { flushTracing, traceEvent, traceRun } from '../adapters/tracing.js';

const failureMessages: Record<string, string> = {
  AGENT_NOT_CONFIGURED: '智能问答尚未配置完整，请配置模型、知识库和检查点后重试。',
  RETRIEVAL_UNAVAILABLE: '知识检索暂不可用，请稍后重新提问。',
  MODEL_UNAVAILABLE: '模型服务暂不可用，请检查模型配置后重新提问。',
  INVALID_PLAN: '暂时无法可靠拆解问题，请将问题分开或补充说明。',
  RUN_TIMEOUT: '这次未能及时回答，请重试。',
  RUN_FAILED: '本次处理未完成，请稍后重新提问。',
  CHAT_QUESTION_FAILED: '预约草稿已保留，这次没有查到结果，可以重试回答。',
  AGENT_CONFIG: '工作流配置无效，请检查服务端配置。',
  MODEL_NOT_CONFIGURED: '模型尚未配置，请填写模型名与API密钥。',
  MODEL_OUTPUT: '模型未返回可靠的结构化结果，请换一种方式提问。',
  KNOWLEDGE_NOT_CONFIGURED: '知识库尚未配置，请先准备知识库及文档映射。',
  KNOWLEDGE_SOURCES: '知识来源配置不可用，请检查已审核的来源清单。',
  RETRIEVAL_RESPONSE: '知识检索返回格式异常，请检查知识库配置。',
  TOOL_TIMEOUT: '业务工具调用超时，请稍后重新提问。',
  TOOL_BUDGET: '本次问题超过工具执行上限，请拆分问题。',
  CHECKPOINT_UNAVAILABLE: '工作流检查点不可用，请完成检查点初始化后重试。',
  CHECKPOINT_BUSY: '该任务的检查点仍在处理，请稍后重新提问。',
  CHECKPOINT_INVALID: '任务检查点不匹配，无法安全恢复，请重新提问。',
  AGENT_OUTPUT: '本次任务未生成有效答案，请重新提问。',
  FORM_UNAVAILABLE: '咨询表单暂不可用，请刷新后重试。',
  FORM_ALREADY_OPEN: '当前会话已有待完成咨询，请继续原表单或先取消。',
  FORM_VALIDATION: '表单信息需要修改，请核对联系方式、拍场及联系同意。',
  INVALID_RESUME: '恢复请求与当前表单不匹配，请刷新后核对。',
  FORM_LIMIT: '本次表单已达到续填上限，请取消后重新创建。',
};

type WorkerSlot = { current?: Promise<void>; wakeRequested: boolean };

export function createWorkflowWorker(
  repository: WorkflowRepository,
  engine: AgentEngine,
  options: {
    concurrency?: number;
    clock?: () => Date;
    pollMs?: number;
    leaseSeconds?: number;
    heartbeatMs?: number;
    timeoutMs?: number;
    report?: () => void;
    forms?: FormRepository;
  } = {},
) {
  const now = options.clock ?? (() => new Date());
  const leaseSeconds = options.leaseSeconds ?? 20;
  const heartbeatMs = options.heartbeatMs ?? Math.min(4_000, (leaseSeconds * 1000) / 4);
  if (
    !Number.isFinite(leaseSeconds) ||
    leaseSeconds <= 0 ||
    !Number.isFinite(heartbeatMs) ||
    heartbeatMs <= 0 ||
    heartbeatMs >= leaseSeconds * 1_000
  )
    throw new RangeError('Workflow heartbeat must be positive and shorter than the lease');
  let stopped = true;
  let timer: ReturnType<typeof setInterval> | undefined;
  const slots = Array.from({ length: options.concurrency ?? 1 }, (): WorkerSlot => ({
    wakeRequested: false,
  }));
  let expiryScan: Promise<void> | undefined;
  let lastReport = -Infinity;

  let preferTask = true;
  async function executeOne() {
    const taskFirst = preferTask;
    preferTask = !preferTask;
    const claimTask = () => repository.claimTask?.(now(), leaseSeconds);
    let task: ClaimedTask | null | undefined;
    let parent: ClaimedRun | null = null;
    if (taskFirst) task = await claimTask();
    if (!task) parent = await repository.claim(now(), leaseSeconds);
    if (!taskFirst && !parent) task = await claimTask();
    const run = task ?? parent;
    // A claim may commit while a shutdown signal is arriving. Finish that lease.
    if (!run) return false;
    const abort = new AbortController();
    let timeout = false;
    let lostLease = false;
    let renewing = false;
    let publishing = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      // A dispatched form write may need to finish/replay against its existing native
      // checkpoint. Its response deadline still limits an independent follow-up run.
      const interactiveDeadline = run.resume ? undefined : run.responseDeadlineAt?.getTime();
      const timeoutMs = options.timeoutMs ?? (run.responseDeadlineAt ? 30_000 : 270_000);
      const signalTimeout = () => {
        timeout = true;
        void traceEvent('run.timeout', {
          level: 'WARNING',
          metadata: { runId: run.runId, attempt: run.attempt },
        });
        abort.abort();
      };
      const emit = async (event: Parameters<WorkflowRepository['append']>[2]) => {
        abort.signal.throwIfAborted();
        // Task results enter the public stream only through the ordered publisher.
        if (task) return;
        if (!(await repository.append(run.runId, run.leaseToken, event, now()))) {
          lostLease = true;
          abort.abort();
          throw new Error('Lease lost');
        }
      };
      const executionMode = executionModeOf(run);
      // claim() has already persisted run.started atomically with the lease.
      await traceRun(
        task ? 'agent.task' : 'agent.run',
        {
          sessionId: run.conversationId,
          runId: run.runId,
          attempt: run.attempt,
          graphVersion: 'agent-v2',
          executionMode,
          resumed: Boolean(run.resume),
          ...(task && {
            taskExecutionId: task.checkpointId,
            taskId: task.task.taskId,
            parentTaskIds: task.dependencies.map((d) => d.taskId),
            role: task.task.type === 'knowledge' ? 'policy' : task.task.type,
          }),
        },
        async () => {
          const remaining =
            interactiveDeadline === undefined
              ? timeoutMs
              : Math.min(timeoutMs, interactiveDeadline - now().getTime());
          if (remaining <= 0) signalTimeout();
          abort.signal.throwIfAborted();
          deadline = setTimeout(signalTimeout, remaining);
          heartbeat = setInterval(() => {
            if (renewing || abort.signal.aborted) return;
            renewing = true;
            const renewal = task
              ? repository.heartbeatTask!(
                  run.runId,
                  task.task.taskId,
                  run.leaseToken,
                  now(),
                  leaseSeconds,
                )
              : repository.heartbeat(run.runId, run.leaseToken, now(), leaseSeconds);
            void renewal
              .then((valid) => {
                if (!valid) {
                  lostLease = true;
                  void traceEvent('lease.lost', {
                    level: 'WARNING',
                    metadata: { runId: run.runId, attempt: run.attempt },
                  });
                  abort.abort();
                }
              })
              .catch(() => {
                lostLease = true;
                void traceEvent('lease.lost', {
                  level: 'WARNING',
                  metadata: { runId: run.runId, attempt: run.attempt },
                });
                abort.abort();
              })
              .finally(() => {
                renewing = false;
              });
          }, heartbeatMs);
          const input = {
            runId: run.runId,
            conversationId: run.conversationId,
            input: run.input,
            history: run.history,
            ...(run.reference && { reference: run.reference }),
            graphVersion: 'agent-v2' as const,
            executionMode,
            ...(run.checkpointId ? { checkpointId: run.checkpointId } : {}),
            ...(run.chatFollowUp ? { chatFollowUp: true } : {}),
            ...(run.resume ? { resume: run.resume } : {}),
          };
          const execution = {
            signal: abort.signal,
            ...(repository.reserveCall && {
              runtime: {
                owner: task
                  ? { kind: 'chat' as const, runId: run.runId, taskId: task.task.taskId }
                  : { kind: 'planning' as const, runId: run.runId },
                reserve: (kind: 'model' | 'tool') =>
                  repository.reserveCall!(
                    run.runId,
                    task?.task.taskId ?? null,
                    run.leaseToken,
                    kind,
                    now(),
                  ),
              },
            }),
            emit,
            ...(interactiveDeadline !== undefined && { responseDeadlineAt: interactiveDeadline }),
            ...(options.forms &&
            executionMode === 'standard' &&
            (!task || task.task.type === 'consultation')
              ? { forms: options.forms.runtime(run.runId, run.leaseToken, now) }
              : {}),
          };
          let answer: AgentAnswer | AgentWaiting;
          if (task?.task.type === 'consultation') {
            if (!execution.forms || !engine.executeConsultation)
              throw new AgentExecutionError('FORM_UNAVAILABLE');
            answer = await engine.executeConsultation(input, task.task, task.dependencies, {
              ...execution,
              forms: execution.forms,
            });
          } else if (task) {
            if (!engine.executeTask) throw new AgentExecutionError('AGENT_CONFIG');
            try {
              answer = await engine.executeTask(task.task, task.dependencies, execution);
            } catch (error) {
              const request =
                error instanceof NeedsSessionScope
                  ? sessionRequest
                  : error instanceof NeedsDependency
                    ? error.request
                    : undefined;
              if (
                !request ||
                (!repository.requestDependency &&
                  !(repository.requestScope && error instanceof NeedsSessionScope))
              )
                throw error;
              abort.signal.throwIfAborted();
              publishing = true;
              const accepted = repository.requestDependency
                ? await repository.requestDependency(
                    run.runId,
                    task.task.taskId,
                    run.leaseToken,
                    request,
                    now(),
                  )
                : await repository.requestScope!(
                    run.runId,
                    task.task.taskId,
                    run.leaseToken,
                    now(),
                  );
              // Rejection may mean a stale lease or a forbidden edge. This
              // second fenced write is a no-op if ownership already changed.
              if (!accepted)
                await repository.failTask!(
                  run.runId,
                  task.task.taskId,
                  run.leaseToken,
                  false,
                  now(),
                );
              wake();
              return;
            }
          } else {
            try {
              answer = await engine.execute(input, {
                ...execution,
                ...(repository.dispatchTasks &&
                  engine.executeTask && {
                    dispatchTasks: async (tasks) => {
                      abort.signal.throwIfAborted();
                      if (
                        !(await repository.dispatchTasks!(run.runId, run.leaseToken, tasks, now()))
                      )
                        throw new AgentExecutionError('RUN_LEASE_LOST');
                      throw new TaskPlanDispatched();
                    },
                  }),
              });
            } catch (error) {
              if (error instanceof TaskPlanDispatched) {
                wake();
                return;
              }
              throw error;
            }
          }
          if (interactiveDeadline !== undefined && now().getTime() >= interactiveDeadline)
            signalTimeout();
          abort.signal.throwIfAborted();
          // The final message, delivery chunks and terminal event commit atomically.
          publishing = true;
          if ('waiting' in answer) {
            if (!options.forms) throw new AgentExecutionError('FORM_UNAVAILABLE');
            await options.forms.pause(run.runId, run.leaseToken, answer.waiting, now());
          } else if (task) {
            await repository.completeTask!(
              run.runId,
              task.task.taskId,
              run.leaseToken,
              answer,
              now(),
            );
            wake();
          } else {
            await repository.complete(run.runId, run.leaseToken, answer, now());
          }
        },
      );
    } catch (error) {
      // The graph may already have committed a checkpoint (or a consultation).
      // Leave the lease recoverable if publishing/checkpoint storage fails.
      const resumeDependencyFailure =
        run.resume &&
        error instanceof AgentExecutionError &&
        [
          'MODEL_UNAVAILABLE',
          'MODEL_NOT_CONFIGURED',
          'AGENT_NOT_CONFIGURED',
          'CHECKPOINT_BUSY',
          'FORM_UNAVAILABLE',
          'TOOL_TIMEOUT',
        ].includes(error.code);
      if (
        publishing ||
        resumeDependencyFailure ||
        (timeout && run.resume) ||
        (error instanceof AgentExecutionError && error.code === 'CHECKPOINT_UNAVAILABLE')
      ) {
        report();
        return true;
      }
      if (!lostLease) {
        const requested = timeout
          ? 'RUN_TIMEOUT'
          : error instanceof AgentExecutionError
            ? error.code
            : 'RUN_FAILED';
        const code = Object.hasOwn(failureMessages, requested) ? requested : 'RUN_FAILED';
        if (task) {
          await repository.failTask!(
            run.runId,
            task.task.taskId,
            run.leaseToken,
            error instanceof AgentError && error.retryable && !timeout,
            now(),
            code === 'FORM_ALREADY_OPEN' ? code : undefined,
          );
          wake();
        } else
          await repository.fail(run.runId, run.leaseToken, code, failureMessages[code]!, now());
      }
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
    }
    return true;
  }
  function report() {
    if (now().getTime() - lastReport >= 30_000) {
      lastReport = now().getTime();
      options.report?.();
    }
  }
  function wakeSlot(slot: WorkerSlot) {
    if (stopped) return;
    slot.wakeRequested = true;
    if (slot.current) return;
    slot.current = drain(slot)
      .catch(report)
      .finally(() => {
        delete slot.current;
        if (slot.wakeRequested) wakeSlot(slot);
      });
  }
  async function drain(slot: WorkerSlot) {
    while (!stopped) {
      slot.wakeRequested = false;
      const worked = await executeOne();
      if (!worked && !slot.wakeRequested) break;
    }
  }
  function wake() {
    for (const slot of slots) wakeSlot(slot);
  }
  function poll() {
    // Expiry must advance even when every execution slot is occupied.
    if (!expiryScan && repository.expireResponses) {
      expiryScan = repository
        .expireResponses(now())
        .catch(report)
        .finally(() => {
          expiryScan = undefined;
        });
    }
    wake();
  }
  return {
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(poll, options.pollMs ?? 1000);
      poll();
    },
    wake,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([...slots.map((slot) => slot.current), expiryScan]);
      await flushTracing();
    },
  };
}
