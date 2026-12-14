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
import type { LotSummary } from './lot-schemas.js';
import type { EngineDependencies } from './engine.js';
import { allows, eligibilityQuestion, isEligibilityQuestion } from './synthesis.js';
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
  policyAudience,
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
    chapter: z.string().trim().min(1).max(300).optional(),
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

function specificLot(c: KnowledgeChunk) {
  return c.scope?.kind === 'session' ? c.scope.lotId : undefined;
}
function usable(evidence: Evidence) {
  return evidence.chunks.filter(
    (c) => (!c.chapter && !needsContext.test(c.text)) || evidence.resolved.includes(c.id),
  );
}

function supplementPlan(
  question: string,
  evidence: Evidence[],
  retriever: ReadServices['retriever'],
) {
  // A second expansion for one session must not starve another session.
  for (const item of [...evidence].sort(
    (a, b) => a.expanded.length + a.searches - b.expanded.length - b.searches,
  )) {
    const hints = policyGap(question, usable(item));
    const anchor = item.chunks.find(
      (c) =>
        !item.expanded.includes(c.id) &&
        (c.chapter
          ? !!retriever.chapter
          : !!retriever.context &&
            (needsContext.test(c.text) ||
              (hints.length > 0 && /保证金|佣金|提货|退还/u.test(c.title + c.text)))),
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
  if (chunks.length <= 10) return chunks;
  // A later expansion must not evict just the exception of an already
  // verified chapter. Admit its entire set of evidence or skip that group.
  const chosen: KnowledgeChunk[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    if (seen.has(chunk.id)) continue;
    const group = chunk.chapter
      ? chunks.filter(
          (c) =>
            c.documentId === chunk.documentId &&
            c.version === chunk.version &&
            c.chapter === chunk.chapter,
        )
      : [chunk];
    for (const part of group) seen.add(part.id);
    if (chosen.length + group.length <= 10) chosen.push(...group);
  }
  return chosen;
}

function assemble(
  answers: AgentAnswer[],
  sessions: SessionRef[],
  truncated: boolean,
  policy: PolicyData,
  lots: LotSummary[],
  sourceIdsByLot: Map<string, string[]>,
  channels?: Map<string, 'online' | 'phone'>,
): AgentAnswer {
  const parts: string[] = [];
  const sources = new Map<string, AgentAnswer['sources'][number]>();
  if (!sessions.length) policy.selection = 'no_match';
  else if (truncated) policy.selection = 'truncated';
  for (const [index, session] of sessions.entries()) {
    const answer = answers[index]!;
    const scopedLots = lots.filter((lot) => lot.sessionId === session.sessionId);
    const lotLabel = scopedLots.length
      ? ' · 图录号 ' + scopedLots.map((lot) => lot.itemCode).join('、')
      : '';
    const lotSources = scopedLots.map(({ lotId }) => ({
      lotId,
      sourceIds: sourceIdsByLot.get(lotId) ?? [],
      ...(channels?.has(lotId) && { eligibilityChannel: channels.get(lotId) }),
    }));
    const missingLotIds = lotSources.filter((l) => !l.sourceIds.length).map((l) => l.lotId);
    const lotScope = scopedLots.length
      ? {
          lotIds: scopedLots.map((l) => l.lotId),
          lotSources,
          ...(missingLotIds.length && { missingLotIds }),
        }
      : {};
    const part = `【${session.title}${lotLabel}】${answer.sources.length ? answer.answer : '有效资料未能确认该专场适用的规定。'}`;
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
    policy.coverage.push({
      scope: session,
      ...lotScope,
      sourceIds: answer.sources.map((s) => s.id),
    });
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
  const { sessions, lots, truncated, ambiguous } = project(task, dependencies);
  const sessionLots = (id?: string) => lots.filter((lot) => lot.sessionId === id);
  const eligibility = task.visibility === 'internal' && isEligibilityQuestion(task.question);
  const remote = eligibility && task.question === eligibilityQuestion('remote');
  const audience = policyAudience(task.question);
  const restrictions = (scope?: PolicyScope) => {
    const lotIds = sessionLots(scope?.sessionId).map((l) => l.lotId);
    return {
      ...audience,
      ...(remote && scope?.channel && { channel: scope.channel }),
      ...(lotIds.length && { lotIds }),
    };
  };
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
  const selected = sessions.slice(0, remote ? Math.floor(perTaskToolLimit / 2) : perTaskToolLimit);
  const targets = (scoped ? selected : [undefined]).flatMap<{
    session: SessionRef | undefined;
    channel: 'online' | 'phone' | undefined;
  }>((session) =>
    remote
      ? [
          { session, channel: 'online' as const },
          { session, channel: 'phone' as const },
        ]
      : [{ session, channel: undefined }],
  );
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
        (remote ? scope?.channel !== 'online' && scope?.channel !== 'phone' : !!scope?.channel) ||
        (scope &&
          !selected.some((s) => s.eventId === scope.eventId && s.sessionId === scope.sessionId))
      )
        throw new AgentError('INVALID_PLAN', '未授权的专场范围。');
      const target = restrictions(scope);
      const chunks = await deps.retriever.retrieve(question, ctx.signal, scope, target, options);
      return chunks.filter(
        (c) =>
          appliesTo(c.scope, scope, target) &&
          (eligibility || relevantPolicyChunk(task.question, c)),
      );
    },
  });
  // Per invocation only. An ID supplied by a question or by another agent can
  // never become an authorisation to read arbitrary document context.
  const anchors = new Map<string, { anchor: KnowledgeChunk; scope: PolicyScope | undefined }>();
  function contextTool(name: 'get_policy_document' | 'get_policy_context') {
    const whole = name === 'get_policy_document';
    return defineTool({
      name,
      roles: ['policy'],
      inputSchema: z.strictObject({ id: chunkSchema.shape.id }),
      outputSchema: z.array(chunkSchema).max(whole ? 10 : 2),
      async execute({ id }, ctx) {
        const stored = anchors.get(id);
        const read = whole ? deps.retriever.chapter : deps.retriever.context;
        if (!stored || !read) throw new AgentError('INVALID_PLAN', '无法核验原文条款范围。');
        const { anchor, scope } = stored;
        const target = restrictions(scope);
        const nearby = Object.keys(target).length
          ? await read.call(deps.retriever, anchor, ctx.signal, scope, target)
          : await read.call(deps.retriever, anchor, ctx.signal, scope);
        const verified = nearby.filter(
          (c) =>
            (whole || c.id !== id) &&
            c.documentId === anchor.documentId &&
            c.version === anchor.version &&
            c.title === anchor.title &&
            c.url === anchor.url &&
            c.chapter === anchor.chapter &&
            appliesTo(c.scope, scope, target) &&
            (c.scope?.kind === 'session' ? c.scope.lotId : undefined) === specificLot(anchor),
        );
        if (
          whole &&
          (!anchor.chapter ||
            verified.length !== nearby.length ||
            !verified.some((c) => c.id === id && c.text === anchor.text) ||
            verified.some((c) => c.text.length > 2000) ||
            verified.reduce((sum, c) => sum + c.text.length, 0) > 6000)
        )
          return [];
        return eligibility
          ? verified
          : verified.filter((c) => relevantPolicyChunk(task.question, c));
      },
    });
  }
  const runtime = onlineRuntime(
    'policy',
    options,
    { kind: 'chat', runId: 'local', taskId: task.taskId },
    taskAnswerSchema,
    [searchTool, contextTool('get_policy_context'), contextTool('get_policy_document')],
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
    canExpand(state) ? supplementPlan(task.question, state.evidence, deps.retriever) : undefined;
  const route = (state: typeof PolicyState.State) =>
    nextExpansion(state) ? ('supplement' as const) : ('render' as const);

  const graph = new StateGraph(PolicyState)
    .addNode('search', async () => {
      const evidence: Evidence[] = [];
      // Initial coverage has priority over optional expansion, even with five sessions.
      for (const { session, channel } of targets) {
        checkAbort(signal);
        const scope: PolicyScope | undefined = session
          ? {
              kind: 'session',
              eventId: session.eventId,
              sessionId: session.sessionId,
              ...(channel && { channel }),
            }
          : undefined;
        const q = channel
          ? eligibilityQuestion(channel === 'online' ? 'online' : 'telephone')
          : task.question;
        const query = session ? session.title + ' ' + q : q;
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
        const context = await runtime.call(
          anchor.chapter ? 'get_policy_document' : 'get_policy_context',
          { id: anchor.id },
        );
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
          chunks: anchor.chapter
            ? combine(context, item.chunks, task.question)
            : combine(item.chunks, context, task.question),
          expanded: [
            ...item.expanded,
            anchor.id,
            ...context.filter((c) => !!c.chapter).map((c) => c.id),
          ],
          resolved: anchor.chapter
            ? [
                ...item.resolved,
                ...context.filter((c) => !needsContext.test(c.text) || supported).map((c) => c.id),
              ]
            : supported
              ? [...item.resolved, anchor.id]
              : item.resolved,
        };
      } else {
        const chunks = await search(item.query + ' ' + plan.hint, item.scope);
        update = {
          ...item,
          searches: item.searches + 1,
          chunks: combine(item.chunks, chunks, task.question),
        };
      }
      // Do not let an expansion silently displace an exception while checking
      // eligibility. Fail this scope closed if all parts cannot fit the budget.
      if (eligibility && item.chunks.some((c) => !update.chunks.some((part) => part.id === c.id)))
        update = { ...update, chunks: [], resolved: [] };
      return {
        evidence: state.evidence.map((e) => (e === item ? update : e)),
        supplements: state.supplements + 1,
      };
    })
    .addNode('render', async (state) => {
      const answers: AgentAnswer[] = [];
      const ids: string[] = [];
      const sourceIdsByLot = new Map<string, string[]>();
      // Remote is not a channel in the source manifest. Query each concrete
      // channel separately, including its session and item exceptions. A
      // generic document alone cannot prove a specific channel is available.
      if (remote) {
        const channels = new Map<string, 'online' | 'phone'>();
        for (const session of selected) {
          const sources = new Map<string, AgentAnswer['sources'][number]>();
          for (const group of state.evidence) {
            const scope = group.scope;
            const channel = scope?.channel;
            if (
              !scope ||
              scope.sessionId !== session.sessionId ||
              (channel !== 'online' && channel !== 'phone')
            )
              continue;
            const verified = new Set(usable(group).map((c) => c.id));
            for (const lot of sessionLots(session.sessionId)) {
              checkAbort(signal);
              if (channels.has(lot.lotId)) continue;
              const applicable = group.chunks.filter(
                (c) => !specificLot(c) || specificLot(c) === lot.lotId,
              );
              if (
                !applicable.some(
                  (c) => c.scope?.kind === 'session' && c.scope.channel === channel,
                ) ||
                !applicable.every(
                  (c) =>
                    verified.has(c.id) &&
                    c.text.length <= 2000 &&
                    (!/(?:本|该)拍品/u.test(c.text) || !!specificLot(c)) &&
                    allows(channel === 'online' ? 'online' : 'telephone', c.text),
                )
              )
                continue;
              const evidence = applicable.map((c) =>
                answerSourceSchema.parse({ ...c, excerpt: c.text }),
              );
              if (new Set([...sources.keys(), ...evidence.map((c) => c.id)]).size > 10) continue;
              if (
                deps.retriever.current &&
                !(await deps.retriever.current(evidence, signal, scope, restrictions(scope)))
              )
                continue;
              channels.set(lot.lotId, channel);
              sourceIdsByLot.set(
                lot.lotId,
                evidence.map((c) => c.id),
              );
              for (const source of evidence) sources.set(source.id, source);
            }
          }
          answers.push({ answer: '已核对网络和电话竞投条件。', sources: [...sources.values()] });
        }
        return {
          result: finish(
            assemble(
              answers,
              selected,
              truncated || selected.length < sessions.length,
              policy,
              lots,
              sourceIdsByLot,
              channels,
            ),
          ),
        };
      }
      for (const evidence of state.evidence) {
        checkAbort(signal);
        const { scope } = evidence;
        const resolved = usable(evidence);
        // A partial chapter, a clipped passage, or an unresolved cross-reference
        // cannot support an affirmative recommendation, even when another
        // passage in this session looks like a positive grant.
        const chunks =
          eligibility &&
          (resolved.length !== evidence.chunks.length ||
            resolved.some(
              (c) => c.text.length > 2000 || (/(?:本|该)拍品/u.test(c.text) && !specificLot(c)),
            ))
            ? []
            : resolved;
        const matching = sessionLots(scope?.sessionId);
        // One retrieval per session. Lot-specific clauses are rendered only
        // for their own item. They never become blanket session conditions.
        const grouped = chunks.some(specificLot) && matching.length > 1;
        const parts: string[] = [];
        const sources = new Map<string, AgentAnswer['sources'][number]>();
        let only: AgentAnswer = missing;
        for (const lot of grouped ? matching : [undefined]) {
          const passages = lot
            ? chunks.filter((c) => !specificLot(c) || specificLot(c) === lot.lotId)
            : chunks;
          // Preserve all applicable clauses for the supervisor. Quoting only
          // passages selected by a layout model could hide a contrary clause.
          let answer: AgentAnswer = eligibility
            ? {
                answer: '已核对适用条款。',
                sources: passages.map((c) => answerSourceSchema.parse({ ...c, excerpt: c.text })),
              }
            : task.schemaVersion && policyGap(task.question, passages).length
              ? missing
              : await answerKnowledge(
                  task.question,
                  scope
                    ? [scope]
                    : dependencies
                        .filter((d) => !('data' in d && d.data.kind === 'event_list'))
                        .map(({ taskId, question, answer }) => ({ taskId, question, answer })),
                  model,
                  { retrieve: async () => passages },
                  signal,
                  {
                    runtimeOptions: options,
                    reranker: deps.reranker,
                    deadlineAt: responseDeadlineAt,
                    ...(scope && { priorSourceIds: ids }),
                  },
                );
          checkAbort(signal);
          if (
            answer.sources.length &&
            deps.retriever.current &&
            !(await deps.retriever.current(answer.sources, signal, scope, restrictions(scope)))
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
          const lotEvidence = answer.sources.map((source) => source.id);
          for (const item of lot ? [lot] : matching) sourceIdsByLot.set(item.lotId, lotEvidence);
          only = answer;
          if (lot) {
            parts.push(
              '图录号 ' +
                lot.itemCode +
                '《' +
                lot.title +
                '》 · ' +
                (answer.sources.length ? answer.answer : '暂无可核验的适用规定。'),
            );
          }
          for (const source of answer.sources) {
            sources.set(source.id, source);
            if (!ids.includes(source.id)) ids.push(source.id);
          }
        }
        answers.push(grouped ? { answer: parts.join('\n'), sources: [...sources.values()] } : only);
      }
      const result = scoped
        ? assemble(answers, selected, truncated, policy, lots, sourceIdsByLot)
        : answers[0]!;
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
