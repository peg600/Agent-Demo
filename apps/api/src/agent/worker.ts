import {
  AgentExecutionError,
  type AgentEngine,
  type FormRepository,
  type WorkflowRepository,
} from './ports.js';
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

// One process executes one run at a time; DB leases also guard against another process.
export function createWorkflowWorker(
  repository: WorkflowRepository,
  engine: AgentEngine,
  options: {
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
  let current: Promise<void> | undefined;
  let wakeRequested = false;
  let expiryScan: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let lastReport = -Infinity;

  async function executeOne() {
    const run = await repository.claim(now(), leaseSeconds);
    if (!run || stopped) return false;
    const abort = new AbortController();
    controller = abort;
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
        if (!(await repository.append(run.runId, run.leaseToken, event, now()))) {
          lostLease = true;
          abort.abort();
          throw new Error('Lease lost');
        }
      };
      // claim() has already persisted run.started atomically with the lease.
      await traceRun(
        'agent.run',
        {
          sessionId: run.conversationId,
          runId: run.runId,
          attempt: run.attempt,
          graphVersion: run.graphVersion ?? 'qa-v1',
          resumed: Boolean(run.resume),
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
            void repository
              .heartbeat(run.runId, run.leaseToken, now(), leaseSeconds)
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
          const answer = await engine.execute(
            {
              runId: run.runId,
              conversationId: run.conversationId,
              input: run.input,
              history: run.history,
              ...(run.graphVersion ? { graphVersion: run.graphVersion } : {}),
              ...(run.checkpointId ? { checkpointId: run.checkpointId } : {}),
              ...(run.chatFollowUp ? { chatFollowUp: true } : {}),
              ...(run.resume ? { resume: run.resume } : {}),
            },
            {
              signal: abort.signal,
              emit,
              ...(interactiveDeadline !== undefined && { responseDeadlineAt: interactiveDeadline }),
              ...(options.forms
                ? { forms: options.forms.runtime(run.runId, run.leaseToken, now) }
                : {}),
            },
          );
          if (interactiveDeadline !== undefined && now().getTime() >= interactiveDeadline)
            signalTimeout();
          abort.signal.throwIfAborted();
          // The final message, delivery chunks and terminal event commit atomically.
          publishing = true;
          if ('waiting' in answer) {
            if (!options.forms) throw new AgentExecutionError('FORM_UNAVAILABLE');
            await options.forms.pause(run.runId, run.leaseToken, answer.waiting, now());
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
      if (!stopped && !lostLease) {
        const requested = timeout
          ? 'RUN_TIMEOUT'
          : error instanceof AgentExecutionError
            ? error.code
            : 'RUN_FAILED';
        const code = Object.hasOwn(failureMessages, requested) ? requested : 'RUN_FAILED';
        await repository.fail(run.runId, run.leaseToken, code, failureMessages[code]!, now());
      }
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      if (controller === abort) controller = undefined;
    }
    return true;
  }
  function report() {
    if (now().getTime() - lastReport >= 30_000) {
      lastReport = now().getTime();
      options.report?.();
    }
  }
  function wake() {
    if (stopped) return;
    wakeRequested = true;
    if (current) return;
    current = drain()
      .catch(report)
      .finally(() => {
        current = undefined;
        if (wakeRequested) wake();
      });
  }
  async function drain() {
    while (!stopped) {
      wakeRequested = false;
      const worked = await executeOne();
      if (!worked && !wakeRequested) break;
    }
  }
  function poll() {
    // Expiry must advance even when the only worker is occupied by another run.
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
      timer.unref();
      poll();
    },
    wake,
    async stop() {
      stopped = true;
      clearInterval(timer);
      controller?.abort();
      await Promise.all([current, expiryScan]);
      await flushTracing();
    },
  };
}
