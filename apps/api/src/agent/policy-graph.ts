import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { defineTool } from '@gard/agent-runtime';
import {
  answerSourceSchema,
  knowledgeScopeSchema,
  sessionScopeSchema,
  knowledgeUnavailableAnswer,
} from '@gard/contracts';
import { z } from 'zod';
import { appliesTo, type KnowledgeChunk, type PolicyScope } from '../adapters/ragflow.js';
import type { EngineDependencies } from './engine.js';
import { AgentError, checkAbort } from './errors.js';
import { referencesSale, type AgentTask } from './planner.js';
import {
  NeedsSessionScope,
  type AgentAnswer,
  type RuntimeOptions,
  type TaskDependencyResult,
} from './ports.js';
import {
  answerKnowledge,
  conflictingPolicy,
  policyGap,
  relevantPolicyChunk,
} from '../tools/knowledge.js';
import { recordOperation } from '../adapters/tracing.js';
import { onlineRuntime, perTaskToolLimit } from './online-runtime.js';
import {
  domainAnswerSchema,
  policyOutcome,
  projectSessionScopes,
  taskAnswerSchema,
  type PolicyData,
  type SessionRef,
} from './protocol.js';

type ReadServices = Pick<EngineDependencies, 'model' | 'retriever' | 'reranker'>;

function project(task: AgentTask, dependencies: TaskDependencyResult[]) {
  const selection = projectSessionScopes(task.bindings ?? [], (id) => {
    const dependency = dependencies.find((d) => d.taskId === id);
    if (!dependency || !task.schemaVersion || task.type !== 'knowledge')
      throw new AgentError('INVALID_PLAN', '无效的范围绑定。');
    const { question, ...answer } = dependency;
    if (!question) throw new AgentError('INVALID_PLAN', '拍场任务问题缺失。');
    return answer;
  });
  return {
    ...selection,
    truncated: selection.truncated || selection.sessions.length > perTaskToolLimit,
  };
}

const chunkSchema = answerSourceSchema
  .extend({
    text: z.string().min(1).max(6000),
    score: z.number().finite(),
    scope: knowledgeScopeSchema.optional(),
  })
  .strict();

const missing: AgentAnswer = {
  answer: knowledgeUnavailableAnswer,
  sources: [],
  feedback: 'no_evidence',
};
const needsContext = /(?:上述|前述|上文|同上|前款|下文|如下条款|见下条|详见附表|以上标准)/u;
const maxSupplements = 2;
const finalAnswerReserveMs = 4000;
type Evidence = {
  scope: PolicyScope | undefined;
  query: string;
  chunks: KnowledgeChunk[];
  expanded: string[];
  resolved: string[];
  searches: number;
};
const PolicyState = Annotation.Root({
  evidence: Annotation<Evidence[]>(),
  supplements: Annotation<number>(),
  result: Annotation<AgentAnswer>(),
});

function usable(evidence: Evidence) {
  return evidence.chunks.filter(
    (c) => !needsContext.test(c.text) || evidence.resolved.includes(c.id),
  );
}

function supplementPlan(question: string, evidence: Evidence[], readContext: boolean) {
  // A second expansion for one session must not starve another session.
  for (const item of [...evidence].sort(
    (a, b) => a.expanded.length + a.searches - b.expanded.length - b.searches,
  )) {
    const hints = policyGap(question, usable(item));
    const anchor =
      readContext &&
      item.chunks.find(
        (c) =>
          !item.expanded.includes(c.id) &&
          (needsContext.test(c.text) ||
            (hints.length > 0 && /保证金|佣金|提货|退还/u.test(c.title + c.text))),
      );
    if (anchor) return { item, anchor };
    const hint = hints[item.searches];
    if (hint) return { item, hint };
  }
}

function combine(original: KnowledgeChunk[], extra: KnowledgeChunk[], question: string) {
  const byId = new Map<string, KnowledgeChunk>();
  for (const chunk of [...original, ...extra]) {
    const prior = byId.get(chunk.id);
    if (
      prior &&
      (prior.documentId !== chunk.documentId ||
        prior.version !== chunk.version ||
        prior.text !== chunk.text)
    )
      throw new AgentError('RETRIEVAL_RESPONSE', '同一证据标识的内容不一致。');
    byId.set(chunk.id, chunk);
  }
  const chunks = [...byId.values()];
  // Preserve initial ranking but let newly verified matches displace irrelevant hits.
  if (chunks.length > 10)
    chunks.sort((a, b) => policyGap(question, [a]).length - policyGap(question, [b]).length);
  return chunks.slice(0, 10);
}

function assemble(
  answers: AgentAnswer[],
  sessions: SessionRef[],
  truncated: boolean,
  policy: PolicyData,
): AgentAnswer {
  const parts: string[] = [];
  const sources = new Map<string, AgentAnswer['sources'][number]>();
  if (!sessions.length) policy.selection = 'no_match';
  else if (truncated) policy.selection = 'truncated';
  for (const [index, session] of sessions.entries()) {
    const answer = answers[index]!;
    const part = `【${session.title}】${answer.sources.length ? answer.answer : '有效资料未能确认该专场适用的规定。'}`;
    if (parts.join('\n\n').length + part.length > 19800) {
      if (!parts.length) {
        parts.push(`【${session.title}】条款过长，请缩小问题范围后再核对。`);
        policy.coverage.push({ scope: session, sourceIds: [] });
      }
      if (sessions.length > parts.length) policy.selection = 'truncated';
      break;
    }
    for (const source of answer.sources) {
      if (sources.has(source.id))
        throw new AgentError('RETRIEVAL_RESPONSE', '不同专场返回相同的证据标识。');
      sources.set(source.id, source);
    }
    policy.coverage.push({ scope: session, sourceIds: answer.sources.map((s) => s.id) });
    parts.push(part);
  }
  if (policy.selection === 'truncated' && parts.length)
    parts.push(`本次仅核对以上 ${parts.length} 个专场，其余匹配专场尚未核对。`);
  return {
    answer: parts.join('\n\n') || '未定位到匹配专场，暂时无法核对专场规定。',
    sources: [...sources.values()],
    ...(!sources.size && { feedback: 'no_evidence' as const }),
  };
}

export async function executePolicy(
  deps: ReadServices,
  task: AgentTask,
  dependencies: TaskDependencyResult[],
  options: RuntimeOptions,
): Promise<AgentAnswer> {
  const { signal, responseDeadlineAt } = options;
  checkAbort(signal);
  if (task.scopeLookup) throw new NeedsSessionScope();
  const { sessions, truncated, ambiguous } = project(task, dependencies);
  const scoped = Boolean(task.bindings?.length);
  if (
    task.schemaVersion &&
    !scoped &&
    (referencesSale(task.question) ||
      dependencies.some((d) => 'data' in d && d.data.kind === 'session_list'))
  )
    throw new AgentError('INVALID_PLAN', '专场条款缺少范围绑定。');
  const policy: PolicyData = { kind: 'policy', coverage: [] };
  const finish = (result: AgentAnswer) =>
    !task.schemaVersion
      ? result
      : domainAnswerSchema.parse({
          ...result,
          taskId: task.taskId,
          schemaVersion: 2,
          data: policy,
          outcome: policyOutcome(policy, result.sources.length),
        });
  if (ambiguous) {
    policy.selection = 'ambiguous';
    return finish({
      answer: '有多个候选拍场，请先确认具体场次，再核对适用规定。',
      sources: [],
      feedback: 'feedback',
    });
  }
  const selected = sessions.slice(0, perTaskToolLimit);
  const targets: (SessionRef | undefined)[] = scoped ? selected : [undefined];
  const searchTool = defineTool({
    name: scoped ? 'search_scoped_policies' : 'search_policies',
    roles: ['policy'],
    inputSchema: z.strictObject({
      question: z.string().min(1).max(2400),
      scope: sessionScopeSchema.optional(),
    }),
    outputSchema: z.array(chunkSchema).max(10),
    async execute({ question, scope }, ctx) {
      if (
        scoped !== Boolean(scope) ||
        (scope &&
          !selected.some((s) => s.eventId === scope.eventId && s.sessionId === scope.sessionId))
      )
        throw new AgentError('INVALID_PLAN', '未授权的专场范围。');
      const chunks = await deps.retriever.retrieve(question, ctx.signal, scope);
      return chunks.filter(
        (c) => appliesTo(c.scope, scope) && relevantPolicyChunk(task.question, c),
      );
    },
  });
  // Per invocation only. An ID supplied by a question or by another agent can
  // never become an authorisation to read arbitrary document context.
  const anchors = new Map<string, { anchor: KnowledgeChunk; scope: PolicyScope | undefined }>();
  const contextTool = defineTool({
    name: 'get_policy_context',
    roles: ['policy'],
    inputSchema: z.strictObject({ id: chunkSchema.shape.id }),
    outputSchema: z.array(chunkSchema).max(2),
    async execute({ id }, ctx) {
      const stored = anchors.get(id);
      if (!stored || !deps.retriever.context)
        throw new AgentError('INVALID_PLAN', '无法核验相邻条款范围。');
      const { anchor, scope } = stored;
      const nearby = await deps.retriever.context(anchor, ctx.signal, scope);
      return nearby.filter(
        (c) =>
          c.id !== id &&
          c.documentId === anchor.documentId &&
          c.version === anchor.version &&
          c.title === anchor.title &&
          c.url === anchor.url &&
          appliesTo(c.scope, scope) &&
          relevantPolicyChunk(task.question, c),
      );
    },
  });
  const runtime = onlineRuntime(
    'policy',
    options,
    { kind: 'chat', runId: 'local', taskId: task.taskId },
    taskAnswerSchema,
    [searchTool, contextTool],
  );
  const model = runtime.wrapModel(deps.model);
  const search = (question: string, scope?: PolicyScope) =>
    runtime.call(searchTool.name, { question, ...(scope && { scope }) });
  const remaining = () => (responseDeadlineAt ?? Infinity) - Date.now();
  const canExpand = (state: typeof PolicyState.State) =>
    task.schemaVersion === 2 &&
    state.supplements < Math.min(maxSupplements, perTaskToolLimit - targets.length) &&
    remaining() > finalAnswerReserveMs;
  const nextExpansion = (state: typeof PolicyState.State) =>
    canExpand(state)
      ? supplementPlan(task.question, state.evidence, Boolean(deps.retriever.context))
      : undefined;
  const route = (state: typeof PolicyState.State) =>
    nextExpansion(state) ? ('supplement' as const) : ('render' as const);

  const graph = new StateGraph(PolicyState)
    .addNode('search', async () => {
      const evidence: Evidence[] = [];
      // Initial coverage has priority over optional expansion, even with five sessions.
      for (const session of targets) {
        checkAbort(signal);
        const scope: PolicyScope | undefined = session
          ? { kind: 'session', eventId: session.eventId, sessionId: session.sessionId }
          : undefined;
        const query = session ? `${session.title} ${task.question}` : task.question;
        const chunks = await search(query, scope);
        evidence.push({ scope, query, chunks, expanded: [], resolved: [], searches: 0 });
      }
      return { evidence, supplements: 0 };
    })
    .addNode('supplement', async (state) => {
      checkAbort(signal);
      const plan = nextExpansion(state);
      if (!plan) return { supplements: state.supplements };
      const { item } = plan;
      let update: Evidence;
      if ('anchor' in plan) {
        const { anchor } = plan;
        anchors.set(anchor.id, { anchor, scope: item.scope });
        const context = await runtime.call('get_policy_context', { id: anchor.id });
        anchors.delete(anchor.id);
        // Mere adjacency (for example, a pickup address next to a fee)
        // does not substantiate a clause which refers to a previous condition.
        const supported = context.some(
          (c) =>
            !needsContext.test(c.text) &&
            (/适用|仅限|除外|如有|不得|须于|只限/u.test(c.text) ||
              policyGap(task.question, [c]).length === 0),
        );
        update = {
          ...item,
          chunks: combine(item.chunks, context, task.question),
          expanded: [...item.expanded, anchor.id],
          resolved: supported ? [...item.resolved, anchor.id] : item.resolved,
        };
      } else {
        const chunks = await search(item.query + ' ' + plan.hint, item.scope);
        update = {
          ...item,
          searches: item.searches + 1,
          chunks: combine(item.chunks, chunks, task.question),
        };
      }
      return {
        evidence: state.evidence.map((e) => (e === item ? update : e)),
        supplements: state.supplements + 1,
      };
    })
    .addNode('render', async (state) => {
      const answers: AgentAnswer[] = [];
      const ids: string[] = [];
      for (const evidence of state.evidence) {
        checkAbort(signal);
        const { scope } = evidence;
        const chunks = usable(evidence);
        let answer =
          task.schemaVersion && policyGap(task.question, chunks).length
            ? missing
            : await answerKnowledge(
                task.question,
                scope
                  ? [scope]
                  : dependencies
                      .filter((d) => !('data' in d && d.data.kind === 'event_list'))
                      .map(({ taskId, question, answer }) => ({
                        taskId,
                        question,
                        answer,
                      })),
                model,
                { retrieve: async () => chunks },
                signal,
                {
                  reranker: deps.reranker,
                  deadlineAt: responseDeadlineAt,
                  ...(scope && { priorSourceIds: ids }),
                },
              );
        checkAbort(signal);
        if (
          answer.sources.length &&
          deps.retriever.current &&
          !(await deps.retriever.current(answer.sources, signal, scope))
        )
          answer = missing;
        if (
          conflictingPolicy(
            task.question,
            answer.sources.map((s) => s.excerpt),
          )
        ) {
          policy.conflict = true;
          answer = {
            ...answer,
            answer: answer.answer + '\n\n资料列出的标准不同，暂时无法确认具体适用哪一项。',
          };
        }
        answers.push(answer);
        ids.push(...answer.sources.map((s) => s.id));
      }
      const result = scoped ? assemble(answers, selected, truncated, policy) : answers[0]!;
      if (!result.sources.length || result.answer.length > 20000) delete policy.conflict;
      return {
        result: finish(
          result.answer.length > 20000
            ? { ...missing, answer: '条款过长，请缩小问题范围后再核对。' }
            : result,
        ),
      };
    })
    .addEdge(START, 'search')
    .addConditionalEdges('search', route)
    .addConditionalEdges('supplement', route)
    .addEdge('render', END)
    .compile({ checkpointer: false });
  const startedAt = Date.now();
  try {
    const state = await graph.invoke(
      { evidence: [], supplements: 0 },
      { signal, recursionLimit: 8 },
    );
    checkAbort(signal);
    await recordOperation('chain', 'policy.resolve', startedAt, {
      metadata: {
        targets: targets.length,
        supplements: state.supplements,
        sources: state.result.sources.length,
        conflict: !!policy.conflict,
      },
    });
    return state.result;
  } catch (error) {
    checkAbort(signal);
    throw error;
  }
}
