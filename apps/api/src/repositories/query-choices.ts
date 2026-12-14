import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  clarificationSchema,
  type ClarificationChoiceRequest,
  type Clarification,
  type LotReference,
} from '@gard/contracts';
import { checkDelivery } from '../adapters/knowledge-releases.js';
import type { FormTask } from '../agent/planner.js';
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
  AND r.pending_resume IS NULL AND t.status='succeeded' AND t.clarification IS NOT NULL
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
    "SELECT * FROM app.workflow_tasks WHERE run_id=$1 AND task_id=$2 AND status='succeeded' FOR UPDATE",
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
       WHERE t.run_id=$1 AND t.plan->>'type' IN ('knowledge','auction')
    ) UPDATE app.workflow_tasks SET status='queued',attempts=0,lease_token=NULL,lease_until=NULL,
      result=NULL,published=false,response_deadline_at=$3,clarification=NULL,
      plan=CASE WHEN task_id=$2 THEN $4::jsonb ELSE plan END
      WHERE run_id=$1 AND task_id IN (SELECT task_id FROM affected)
      AND status IN ('succeeded','failed','blocked','queued','running')`,
    [runId, taskId, deadline, JSON.stringify(plan)],
  );
  if (!updated.rowCount) staleChoice();
}
