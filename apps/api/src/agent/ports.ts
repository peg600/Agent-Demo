import type {
  Clarification,
  ClarificationChoiceRequest,
  AnswerSource,
  RunEvent,
  RunEventType,
  WorkflowRun,
} from '@gard/contracts';
import type { Continuation } from './continuation.js';
import type { DependencyRequest } from './synthesis.js';
import type { FormTask } from './form-planner.js';
import type { ExecutionContext } from '@gard/agent-runtime';
import type { AgentAnswer } from './protocol.js';
export type { AgentAnswer } from './protocol.js';
export type RuntimeOptions = {
  signal: AbortSignal;
  responseDeadlineAt?: number;
  runtime?: Pick<ExecutionContext, 'owner' | 'reserve'>;
};
import type {
  ConsultationPatch,
  ConsultationReceipt,
  FormDraft,
  ResumeFormInput,
} from '@gard/contracts';

export class AgentExecutionError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

export type RunInput = {
  runId: string;
  conversationId: string;
  input: string;
  reference?: Continuation;
  history: { role: 'user' | 'assistant'; content: string }[];
  graphVersion?: 'qa-v1' | 'agent-v2';
  executionMode?: 'standard' | 'read_only';
  checkpointId?: string;
  chatFollowUp?: boolean;
  resume?: ResumeFormInput | null;
};
// Before executionMode was persisted, only agent-v2 was allowed to change forms.
export function executionModeOf(input: Pick<RunInput, 'executionMode' | 'graphVersion'>) {
  if (input.graphVersion === 'qa-v1') return 'read_only';
  return input.executionMode ?? (input.graphVersion === 'agent-v2' ? 'standard' : 'read_only');
}
export const responseBudgetMs = 15_000;
export const responseDeadline = (now: Date) => new Date(now.getTime() + responseBudgetMs);

export type ClaimedRun = RunInput & {
  leaseToken: string;
  attempt: number;
  responseDeadlineAt?: Date;
};
export type AgentEvent = {
  type: RunEventType;
  message: string | null;
  taskId: string | null;
  taskType?: FormTask['type'];
};
export class TaskPlanDispatched extends Error {}
export class NeedsSessionScope extends Error {}
export type TaskDependencyResult = AgentAnswer & { taskId: string; question: string };
export type ClaimedTask = ClaimedRun & {
  task: FormTask;
  dependencies: TaskDependencyResult[];
  checkpointId: string;
};
export function combinedFeedback(results: AgentAnswer[]): Pick<AgentAnswer, 'feedback'> {
  if (!results.length || results.some((result) => !result.feedback)) return {};
  return {
    feedback: results.every((result) => result.feedback === 'no_evidence')
      ? 'no_evidence'
      : 'feedback',
  };
}
export type AgentWaiting = {
  waiting: {
    interruptId: string;
    draftId: string;
    draftVersion: number;
    prompt: string;
    sources?: AnswerSource[];
  };
};
export interface FormRuntime {
  ensure(fields: ConsultationPatch): Promise<FormDraft>;
  read(): Promise<FormDraft>;
  update(requestId: string, expectedVersion: number, fields: ConsultationPatch): Promise<FormDraft>;
  submit(requestId: string, expectedVersion: number): Promise<ConsultationReceipt>;
}
export interface FormRepository {
  runtime(runId: string, token: string, clock: () => Date): FormRuntime;
  draft(digest: string, runId: string, now: Date): Promise<FormDraft>;
  resume(
    digest: string,
    runId: string,
    input: ResumeFormInput,
    now: Date,
  ): Promise<{ data: WorkflowRun; duplicate: boolean }>;
  pause(
    runId: string,
    token: string,
    waiting: AgentWaiting['waiting'],
    now: Date,
  ): Promise<boolean>;
  close(): Promise<void>;
}
export interface AgentEngine {
  execute(
    input: RunInput,
    options: {
      signal: AbortSignal;
      emit(event: AgentEvent): Promise<void>;
      forms?: FormRuntime;
      responseDeadlineAt?: number;
      runtime?: Pick<ExecutionContext, 'owner' | 'reserve'>;
      dispatchTasks?(tasks: FormTask[]): Promise<void>;
    },
  ): Promise<AgentAnswer | AgentWaiting>;
  executeTask?(
    task: FormTask,
    dependencies: TaskDependencyResult[],
    options: RuntimeOptions,
  ): Promise<AgentAnswer>;
  executeConsultation?(
    input: RunInput,
    task: FormTask,
    dependencies: TaskDependencyResult[],
    options: {
      signal: AbortSignal;
      emit(event: AgentEvent): Promise<void>;
      forms: FormRuntime;
      responseDeadlineAt?: number;
    },
  ): Promise<AgentAnswer | AgentWaiting>;
  close(): Promise<void>;
}
export interface WorkflowRepository {
  clarifications?(digest: string, conversationId: string, now: Date): Promise<Clarification[]>;
  choose?(
    digest: string,
    conversationId: string,
    request: ClarificationChoiceRequest,
    now: Date,
  ): Promise<{ runId: string }>;
  detail(digest: string, id: string, now: Date): Promise<WorkflowRun>;
  list(digest: string, conversationId: string, now: Date): Promise<WorkflowRun[]>;
  snapshot(
    digest: string,
    conversationId: string,
    now: Date,
  ): Promise<{ data: WorkflowRun[]; eventCursor: number; previews: RunEvent[] }>;
  events(
    digest: string,
    id: string,
    after: number,
    now: Date,
  ): Promise<{ data: RunEvent[]; run: WorkflowRun }>;
  cancel(
    digest: string,
    id: string,
    now: Date,
    expectedFormSequence?: number,
  ): Promise<WorkflowRun>;
  retryQuestion?(
    digest: string,
    id: string,
    requestId: string,
    now: Date,
    taskId?: string,
  ): Promise<WorkflowRun>;
  retryForm?(
    digest: string,
    id: string,
    requestId: string,
    now: Date,
    expectedSequence: number,
  ): Promise<WorkflowRun>;
  claim(now: Date, leaseSeconds: number): Promise<ClaimedRun | null>;
  dispatchTasks?(id: string, token: string, tasks: FormTask[], now: Date): Promise<boolean>;
  requestDependency?(
    id: string,
    taskId: string,
    token: string,
    request: DependencyRequest,
    now: Date,
  ): Promise<boolean>;
  requestScope?(id: string, taskId: string, token: string, now: Date): Promise<boolean>;
  reserveCall?(
    runId: string,
    taskId: string | null,
    token: string,
    kind: 'model' | 'tool',
    now: Date,
  ): Promise<boolean>;
  claimTask?(now: Date, leaseSeconds: number): Promise<ClaimedTask | null>;
  heartbeatTask?(
    runId: string,
    taskId: string,
    token: string,
    now: Date,
    leaseSeconds: number,
  ): Promise<boolean>;
  completeTask?(
    runId: string,
    taskId: string,
    token: string,
    answer: AgentAnswer,
    now: Date,
  ): Promise<boolean>;
  failTask?(
    runId: string,
    taskId: string,
    token: string,
    retryable: boolean,
    now: Date,
    formConflict?: 'FORM_ALREADY_OPEN',
  ): Promise<boolean>;
  expireResponses?(now: Date): Promise<void>;
  heartbeat(id: string, token: string, now: Date, leaseSeconds: number): Promise<boolean>;
  append(id: string, token: string, event: AgentEvent, now: Date): Promise<boolean>;
  complete(id: string, token: string, answer: AgentAnswer, now: Date): Promise<boolean>;
  fail(id: string, token: string, code: string, message: string, now: Date): Promise<boolean>;
  close(): Promise<void>;
}
