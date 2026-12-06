import { randomUUID } from 'node:crypto';
import { MemorySaver } from '@langchain/langgraph';
import type { ResumeFormInput } from '@gard/contracts';
import { createCheckpointedEngine } from '../../src/agent/engine.js';
import { AgentError } from '../../src/agent/errors.js';
import type { AgentAnswer, AgentEvent, AgentWaiting, RunInput } from '../../src/agent/ports.js';
import type { StructuredModel } from '../../src/adapters/deepseek.js';
import type { KnowledgeRetriever } from '../../src/adapters/ragflow.js';
import type { KnowledgeReranker } from '../../src/adapters/tei-reranker.js';
import { createMemoryForms, fixtureAuctions } from './fixtures.js';
import { score, type Actual } from './score.js';
import type { EvalCase, Expectation } from './types.js';

export async function runCase(
  testCase: EvalCase,
  model: StructuredModel,
  retriever: KnowledgeRetriever,
  reranker?: KnowledgeReranker,
) {
  const startedAt = Date.now();
  const input: RunInput = {
    runId: randomUUID(),
    conversationId: randomUUID(),
    graphVersion: 'agent-v2',
    input: testCase.question,
    history: testCase.history ?? [],
  };
  const engine = createCheckpointedEngine({
    model,
    retriever,
    auctions: fixtureAuctions(testCase.fixtures?.sessions ?? []),
    checkpointer: new MemorySaver(),
    reranker,
  });
  const forms = createMemoryForms(input.runId, input.conversationId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  const planTypes: string[] = [];
  const failures: string[] = [];
  const steps: {
    action: string;
    status: Actual['status'];
    documentIds: string[];
    submissionCount: number;
  }[] = [];
  let result: AgentAnswer | AgentWaiting | null = null;
  let previousConfirm: ResumeFormInput | undefined;
  let status: Actual['status'] = 'failed';
  let answer = '';
  let documentIds: string[] = [];
  let error: string | null = null;
  let stepName = 'initial';

  const execute = (resume?: ResumeFormInput) =>
    engine.execute(resume ? { ...input, resume } : input, {
      signal: controller.signal,
      forms: forms.runtime,
      emit: async (event: AgentEvent) => {
        if (event.type === 'task.started') {
          if (!event.taskType) throw new Error('task.started missing taskType');
          planTypes.push(event.taskType);
        }
      },
    });
  const assess = (expected: Expectation) => {
    const waiting = result && 'waiting' in result ? result.waiting : undefined;
    const final = result && 'answer' in result ? result : undefined;
    status = result ? (waiting ? 'waiting_input' : 'completed') : 'aborted';
    answer = waiting?.prompt ?? final?.answer ?? '';
    documentIds = (waiting?.sources ?? final?.sources ?? []).map((source) => source.documentId);
    const submissionCount = forms.submissionCount();
    steps.push({ action: stepName, status, documentIds, submissionCount });
    const actual = {
      planTypes,
      status,
      text: answer,
      documentIds,
      submissionCount,
      draft: forms.current(),
    };
    failures.push(...score(expected, actual).map((failure) => `${stepName}: ${failure}`));
  };

  try {
    result = await execute();
    assess(testCase.expect);
    for (const [index, step] of (testCase.steps ?? []).entries()) {
      stepName = `${index + 1}.${step.action}`;
      if (step.action === 'repeatConfirm') {
        if (!previousConfirm || !result || !('answer' in result))
          throw new Error('no completed confirmation to repeat');
        const previousAnswer = result.answer;
        const previousReceiptId = forms.current()?.receipt?.id;
        result = await execute(previousConfirm);
        if (
          !previousReceiptId ||
          forms.current()?.receipt?.id !== previousReceiptId ||
          !('answer' in result) ||
          result.answer !== previousAnswer
        ) {
          failures.push(`${stepName}: replay changed the receipt or final answer`);
        }
      } else {
        if (!result || !('waiting' in result)) throw new Error('expected a form interruption');
        const base = {
          requestId: randomUUID(),
          interruptId: result.waiting.interruptId,
          expectedVersion: result.waiting.draftVersion,
        };
        if (step.action === 'update') {
          result = await execute({ ...base, action: 'update', fields: step.fields });
        } else {
          const confirm = { ...base, action: 'confirm', confirmed: true } as const;
          previousConfirm = confirm;
          if (step.action === 'abortBeforeConfirm') controller.abort();
          try {
            result = await execute(confirm);
          } catch (cause) {
            if (
              step.action !== 'abortBeforeConfirm' ||
              !(cause instanceof AgentError) ||
              cause.code !== 'RUN_CANCELLED'
            )
              throw cause;
            result = null;
          }
        }
      }
      assess(step.expect);
    }
  } catch (cause) {
    status = 'failed';
    error = cause instanceof Error ? cause.message : String(cause);
    failures.push(`${stepName}: ${error}`);
  } finally {
    clearTimeout(timer);
    await engine.close();
  }
  return {
    id: testCase.id,
    category: testCase.category,
    critical: testCase.critical ?? false,
    ok: failures.length === 0,
    failures,
    planTypes,
    status,
    sources: documentIds.length,
    steps,
    documentIds,
    latencyMs: Date.now() - startedAt,
    answer: answer.slice(0, 2000),
    error,
  };
}
