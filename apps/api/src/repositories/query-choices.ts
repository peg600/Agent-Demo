import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  clarificationSchema,
  type ClarificationChoiceRequest,
  type Clarification,
  type LotReference,
} from '@gard/contracts';
import { checkDelivery } from '../adapters/knowledge-releases.js';
import { taskSchema, type FormTask } from '../agent/planner.js';
import { continuationRequest, type Continuation } from '../agent/continuation.js';
import { domainAnswerSchema, type AgentAnswer } from '../agent/protocol.js';
import { ConversationError } from './conversation-repository.js';

export function lotReferences(answer: AgentAnswer | null): LotReference[] {
  if (!answer || !('data' in answer) || answer.data.kind !== 'session_list') return [];
  const { lots, seedLot } = answer.data;
  return [
    ...(lots ?? []).map(({ lotId, recordVersion }) => ({ lotId, recordVersion })),
    ...(seedLot ? [seedLot] : []),
  ];
}

export function currentEvidence(client: PoolClient, answer: AgentAnswer) {
  const lots = lotReferences(answer);
  const sources = process.env.KNOWLEDGE_RELEASES === 'database' ? answer.sources : [];
  return (!lots.length && !sources.length) || checkDelivery(client, sources, lots);
}

type ChoiceRow = {
  run_id: string;
  task_id: string;
  choice_version: number;
  clarification: unknown;
  plan: FormTask;
  result: unknown;
};

// The last visible catalogue response, never an older row from a different
// conversation or an internal candidate. Fail closed on multiple lists, stale
// evidence, unseen/truncated fields, ambiguous pronouns or changed catalogue IDs.
export async function previousSelection(
  client: PoolClient,
  conversationId: string,
  runId: string,
  input: string,
  now: Date,
): Promise<Continuation | undefined> {
  const request = continuationRequest(input);
  if (!request) return;
  const { rows } = await client.query<ChoiceRow & { content: string; created_at: Date }>(
    `WITH prior AS (
       SELECT m.run_id,m.content,m.created_at FROM app.messages m
       JOIN app.workflow_runs prior_run ON prior_run.id=m.run_id AND prior_run.conversation_id=m.conversation_id
       JOIN app.workflow_runs current_run ON current_run.id=$2 AND current_run.conversation_id=m.conversation_id
       JOIN app.messages question ON question.id=current_run.user_message_id AND question.conversation_id=m.conversation_id
       WHERE m.conversation_id=$1 AND m.sequence<question.sequence AND m.role='assistant' AND m.output_key='final'
         AND EXISTS(SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=m.run_id AND t.published AND t.plan->>'type'='auction' AND t.plan->>'visibility' IS DISTINCT FROM 'internal')
       ORDER BY m.sequence DESC LIMIT 1)
       SELECT t.*,p.created_at,p.content FROM prior p JOIN app.workflow_tasks t ON t.run_id=p.run_id
       WHERE t.published AND t.plan->>'type'='auction' AND t.plan->>'visibility' IS DISTINCT FROM 'internal'
       AND t.status='succeeded' AND t.clarification IS NULL`,
    [conversationId, runId],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row || +row.created_at + 30 * 60_000 <= +now) return;
  const task = taskSchema.safeParse(row.plan);
  const parsed = domainAnswerSchema.safeParse(row.result);
  if (
    !task.success ||
    !parsed.success ||
    task.data.taskId !== row.task_id ||
    parsed.data.taskId !== row.task_id ||
    task.data.schemaVersion !== 2 ||
    !row.content.includes(parsed.data.answer) ||
    !(await currentEvidence(client, parsed.data))
  )
    return;
  const { data } = parsed.data;
  if (data.kind === 'policy' || data.ambiguous) return;
  if (request.kind === 'page') {
    if (
      task.data.dependsOn.length ||
      task.data.selectedSession ||
      task.data.selectedLot ||
      task.data.arguments.recommend ||
      (data.kind === 'session_list' && data.mode !== 'list')
    )
      return;
    const current = task.data.arguments.page ?? 1;
    const page =
      request.page === 'next'
        ? current + 1
        : request.page === 'previous'
          ? current - 1
          : request.page;
    if (page < 1 || page > 1000) return;
    return {
      args: { ...task.data.arguments, page },
      ...(task.data.selectedEvent && { eventId: task.data.selectedEvent }),
    };
  }
  if (
    data.kind !== 'session_list' ||
    (request.kind === 'lot' && !data.lots?.length) ||
    (request.kind === 'session' && data.lots?.length)
  )
    return;
  const list = data.lots ?? data.sessions;
  if (
    request.index === undefined &&
    (list.length !== 1 || data.mode === 'recommend' || parsed.data.outcome === 'partial')
  )
    return;
  const index = request.index ?? 0;
  const lot = data.lots?.[index];
  if (data.lots && !lot) return;
  const session = lot
    ? data.sessions.find((s) => s.sessionId === lot.sessionId)
    : data.sessions[index];
  if (!session || (!lot && request.similar)) return;
  const match = await client.query(
    'SELECT 1 FROM app.auctions WHERE id=$1 AND event_id=$2 AND title=$3 FOR SHARE',
    [session.sessionId, session.eventId, session.title],
  );
  if (!match.rowCount) return;
  return {
    eventId: session.eventId,
    sessionId: session.sessionId,
    ...(lot && { lot: { lotId: lot.lotId, recordVersion: lot.recordVersion } }),
    args: {
      q: session.title.length <= 100 ? session.title : null,
      city: null,
      category: null,
      status: null,
      dateFrom: null,
      dateTo: null,
      recommend: false,
      ...(lot
        ? {
            lot: {
              mode: request.similar ? 'similar' : 'detail',
              itemCode: lot.itemCode,
              title: lot.title,
              artistName: lot.artistName,
            },
          }
        : { intent: 'session_detail' }),
    },
  };
}

function candidates(answer: AgentAnswer) {
  if (!('data' in answer) || answer.outcome !== 'need_clarification') return [];
  const { data } = answer;
  if (data.kind === 'event_list')
    return data.events.map((e) => ({
      label: [e.title, e.city, e.startsAt.slice(0, 10)].join(' · '),
      select: { selectedEvent: e.eventId },
    }));
  if (data.kind !== 'session_list') return [];
  if (data.lots?.length)
    return data.lots.map((l) => ({
      label: [
        l.artistName + '《' + l.title + '》',
        l.creationYear && l.creationYear + '年',
        '图录号 ' + l.itemCode,
        l.sessionId,
      ]
        .filter(Boolean)
        .join(' · '),
      select: { selectedLot: { lotId: l.lotId, recordVersion: l.recordVersion } },
    }));
  return data.sessions.map((s) => ({
    label:
      data.sessions.filter((other) => other.title === s.title).length > 1
        ? s.title + ' · ' + s.sessionId
        : s.title,
    select: { selectedEvent: s.eventId, selectedSession: s.sessionId },
  }));
}

export function newChoices(
  runId: string,
  plan: FormTask,
  answer: AgentAnswer,
  version: number,
  now: Date,
) {
  if (plan.type !== 'auction') return null;
  const options = candidates(answer);
  if (!options.length) return null;
  return clarificationSchema.parse({
    runId,
    taskId: plan.taskId,
    version,
    question: plan.question,
    expiresAt: new Date(+now + 30 * 60_000).toISOString(),
    choices: options.map(({ label }) => ({ id: randomUUID(), label })),
  });
}

const pending = `FROM app.workflow_tasks t JOIN app.workflow_runs r ON t.run_id=r.id
  WHERE r.conversation_id=$1 AND r.status IN ('completed','waiting_input','failed')
  AND r.pending_resume IS NULL AND t.status IN ('succeeded','waiting_input') AND t.clarification IS NOT NULL
  AND (t.clarification->>'expiresAt')::timestamptz>$2`;

export async function pendingChoices(client: PoolClient, conversationId: string, now: Date) {
  const { rows } = await client.query<ChoiceRow>(
    `SELECT t.* ${pending} ORDER BY r.created_at DESC,t.display_order LIMIT 100`,
    [conversationId, now],
  );
  const result: Clarification[] = [];
  for (const row of rows) {
    const answer = domainAnswerSchema.safeParse(row.result);
    const view = clarificationSchema.safeParse(row.clarification);
    if (
      answer.success &&
      view.success &&
      view.data.version === row.choice_version &&
      view.data.runId === row.run_id &&
      view.data.taskId === row.task_id &&
      (await currentEvidence(client, answer.data))
    )
      result.push(view.data);
  }
  return result;
}

export async function rejectUntargetedChoice(
  client: PoolClient,
  conversationId: string,
  content: string,
  now: Date,
) {
  if (
    !/^(?:我)?(?:选|要|查|看)?(?:第)?[一二三四五六七八九十两1-9]\d?(?:个|项|件|场|幅|张)?(?:吧|的)?[。！!]?$/u.test(
      content.replace(/\s/g, ''),
    )
  )
    return;
  const found = await client.query(`SELECT 1 ${pending} LIMIT 1`, [conversationId, now]);
  if (found.rowCount)
    throw new ConversationError(
      409,
      'CHOICE_TARGET_REQUIRED',
      '请点击对应问题下方的选项，预约内容会保留。',
    );
}

export function staleChoice(): never {
  throw new ConversationError(
    409,
    'CLARIFICATION_EXPIRED',
    '该选项已使用、过期或资料已更新，请刷新后重新查询。',
  );
}

// Caller already owns the visitor's run and conversation locks. Only a random
// choice handle crosses the wire; actual catalogue keys come from the saved result.
export async function applyChoice(
  client: PoolClient,
  request: ClarificationChoiceRequest,
  now: Date,
  deadline: Date,
) {
  const { runId, taskId, version, choiceId } = request;
  const {
    rows: [row],
  } = await client.query<ChoiceRow>(
    "SELECT * FROM app.workflow_tasks WHERE run_id=$1 AND task_id=$2 AND status IN ('succeeded','waiting_input') FOR UPDATE",
    [runId, taskId],
  );
  if (!row || row.choice_version !== version || !row.clarification) staleChoice();
  const view = clarificationSchema.parse(row.clarification);
  if (
    view.version !== version ||
    view.runId !== runId ||
    view.taskId !== taskId ||
    Date.parse(view.expiresAt) <= +now
  )
    staleChoice();
  const answer = domainAnswerSchema.parse(row.result);
  const index = view.choices.findIndex((c) => c.id === choiceId);
  const option = candidates(answer)[index];
  if (
    !option ||
    option.label !== view.choices[index]?.label ||
    answer.taskId !== taskId ||
    !(await currentEvidence(client, answer))
  )
    staleChoice();
  if (answer.data.kind === 'session_list' && !answer.data.lots?.length) {
    const s = answer.data.sessions[index]!;
    if (
      !(
        await client.query(
          'SELECT 1 FROM app.auctions WHERE id=$1 AND event_id=$2 AND title=$3 FOR SHARE',
          [s.sessionId, s.eventId, s.title],
        )
      ).rowCount
    )
      staleChoice();
  } else if (answer.data.kind === 'event_list') {
    const e = answer.data.events[index]!;
    if (
      !(
        await client.query(
          'SELECT 1 FROM app.auction_events WHERE id=$1 AND title=$2 AND starts_at=$3 FOR SHARE',
          [e.eventId, e.title, e.startsAt],
        )
      ).rowCount
    )
      staleChoice();
  }
  const plan = { ...row.plan, ...option.select };
  // Never wake a form or reuse its checkpoint. Existing siblings stay immutable.
  const updated = await client.query(
    `WITH RECURSIVE affected(task_id) AS (
       SELECT $2::text UNION
       SELECT t.task_id FROM app.workflow_tasks t JOIN affected d ON (t.plan->'dependsOn') ? d.task_id
       WHERE t.run_id=$1 AND (t.plan->>'type' IN ('knowledge','auction','synthesis') OR
         (t.plan->>'type'='consultation' AND t.status='queued' AND t.attempts=0))
    ) UPDATE app.workflow_tasks SET status='queued',attempts=0,lease_token=NULL,lease_until=NULL,
      result=NULL,published=false,response_deadline_at=$3,clarification=NULL,
      plan=CASE WHEN task_id=$2 THEN $4::jsonb ELSE plan END
      WHERE run_id=$1 AND task_id IN (SELECT task_id FROM affected)
      AND status IN ('succeeded','failed','blocked','queued','running','waiting_input')`,
    [runId, taskId, deadline, JSON.stringify(plan)],
  );
  if (!updated.rowCount) staleChoice();
}
