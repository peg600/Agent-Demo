import { isDeepStrictEqual } from 'node:util';
import {
  dependencySchema,
  sessionRequest,
  eligibilityTask,
  synthesize,
  synthesisReplySchema,
  type DependencyRequest,
} from '../agent/synthesis.js';
import { permitVersionedDispatch } from './workflow-handoff.js';
import { currentEvidence, newChoices } from './query-choices.js';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { resumeFormSchema, runEventSchema } from '@gard/contracts';
import { matchesPolicyScopes, taskAnswerSchema } from '../agent/protocol.js';
export { taskAnswerSchema } from '../agent/protocol.js';
import {
  combinedFeedback,
  type AgentAnswer,
  type AgentEvent,
  type ClaimedTask,
} from '../agent/ports.js';
import { integerSetting } from '../agent/errors.js';
import { conditionMet, consultationPermitted } from '../agent/planner.js';
import { orderedFormTasks, type FormTask } from '../agent/form-planner.js';

type Row = {
  task_id: string;
  choice_version: number;
  clarification: { expiresAt: string } | null;
  plan: FormTask;
  display_order: number;
  status:
    | 'queued'
    | 'running'
    | 'waiting_input'
    | 'succeeded'
    | 'failed'
    | 'blocked'
    | 'skipped'
    | 'cancelled';
  attempts: number;
  lease_token: string | null;
  lease_until: Date | null;
  response_deadline_at: Date | null;
  checkpoint_id: string;
  result: (AgentAnswer & { errorCode?: 'FORM_ALREADY_OPEN' }) | null;
  published: boolean;
};
type Run = {
  id: string;
  conversation_id: string;
  status: string;
  execution_mode: 'standard' | 'read_only';
  input: string;
  history: ClaimedTask['history'];
  response_deadline_at: Date | null;
  pending_resume: unknown;
  task_tool_calls: number;
  runtime_tool_calls: number;
  chat_follow_up: boolean;
};
const parentColumns = `r.id,r.conversation_id,r.status,r.execution_mode,r.input,r.history,
  r.response_deadline_at,r.pending_resume,r.task_tool_calls,r.runtime_tool_calls,
  EXISTS (SELECT 1 FROM app.messages m WHERE m.id=r.user_message_id AND m.chat_follow_up IS NOT NULL) AS chat_follow_up`;
const active = "r.status IN ('queued','running','waiting_input')";
export async function workflowEvent(client: PoolClient, id: string, data: AgentEvent, now: Date) {
  const parsed = runEventSchema
    .omit({ id: true, runId: true, seq: true, createdAt: true })
    .parse(data);
  const sequence = await client.query<{ seq: number }>(
    'UPDATE app.workflow_runs SET next_event_sequence = next_event_sequence + 1, updated_at = GREATEST(updated_at, $2) WHERE id = $1 RETURNING next_event_sequence - 1 AS seq',
    [id, now],
  );
  await client.query(
    'INSERT INTO app.run_events (id, run_id, seq, type, message, task_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [randomUUID(), id, sequence.rows[0]!.seq, parsed.type, parsed.message, parsed.taskId, now],
  );
}
async function rows(client: PoolClient, id: string) {
  return (
    await client.query<Row>(
      'SELECT * FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
      [id],
    )
  ).rows;
}
async function parent(client: PoolClient, id: string) {
  return (
    await client.query<Run>(
      `SELECT ${parentColumns} FROM app.workflow_runs r WHERE r.id=$1 AND ${active} FOR UPDATE OF r`,
      [id],
    )
  ).rows[0];
}
const terminal = (row: Row) => ['succeeded', 'failed', 'blocked', 'skipped'].includes(row.status);
function userFacing(row: Row) {
  return (
    row.plan.visibility !== 'internal' &&
    (row.status !== 'skipped' || (row.result && 'answer' in row.result)) &&
    !(row.plan.runWhen && row.status === 'blocked')
  );
}
function visibleCount(items: Row[]) {
  return items.filter((t) => userFacing(t) && (!t.plan.runWhen || t.status !== 'queued')).length;
}
function displayable(row: Row) {
  return (
    terminal(row) ||
    (row.status === 'waiting_input' && !!row.result) ||
    (row.plan.type === 'consultation' && !!row.result && row.status !== 'cancelled')
  );
}
const failureText = '这项问题暂时无法回答。';
const blockedText = '这项问题所依赖的任务未能完成。';
function aggregate(items: Row[], total: number): AgentAnswer {
  const results = items.map<AgentAnswer>(
    (r) =>
      r.result ?? {
        answer: terminal(r)
          ? r.status === 'blocked'
            ? blockedText
            : failureText
          : '正在重试这项问题。',
        sources: [],
        feedback: 'feedback',
      },
  );
  const sources = [
    ...new Map(results.flatMap((r) => r.sources).map((s) => [s.id, s])).values(),
  ].slice(0, 50);
  const sections = items.map((r, i) => {
    const title = total === 1 ? '' : `${i + 1}. ${r.plan.question}\n`;
    return title + results[i]!.answer;
  });
  // Keep short answers in full and distribute the remaining wire budget among
  // longer sections. Every settled task keeps a visible slot.
  let remaining = 20000 - 2 * (sections.length - 1);
  const indexes = sections
    .map((_, i) => i)
    .sort((a, b) => sections[a]!.length - sections[b]!.length);
  for (const [i, index] of indexes.entries()) {
    const allowed = Math.floor(remaining / (sections.length - i));
    if (sections[index]!.length > allowed)
      sections[index] = sections[index]!.slice(0, allowed - 1) + '…';
    remaining -= sections[index]!.length;
  }
  return { answer: sections.join('\n\n'), sources, ...combinedFeedback(results) };
}
function descendants(items: Row[], initial: string[], accept: (task: Row) => boolean) {
  const selected = new Set(initial);
  for (let i = 0; i < items.length; i++) {
    const before = selected.size;
    for (const row of items)
      if (accept(row) && row.plan.dependsOn.some((d) => selected.has(d))) selected.add(row.task_id);
    if (before === selected.size) break;
  }
  return [...selected];
}
// The first durable preview reserves a position across retries, resumes and restarts.
async function previouslyPublished(client: PoolClient, id: string, items: Row[]) {
  const firstPreviews = await client.query<{ task_id: string }>(
    `SELECT task_id FROM app.run_events WHERE run_id=$1 AND task_id IS NOT NULL
       AND type IN ('answer.preview','answer.preview.feedback','answer.preview.no_evidence')
     GROUP BY task_id ORDER BY min(seq)`,
    [id],
  );
  const byId = new Map(items.filter(userFacing).map((row) => [row.task_id, row]));
  return firstPreviews.rows.flatMap(({ task_id }) => byId.get(task_id) ?? []);
}

// The caller holds the parent lease lock. Only the projection used for the
// new delivery is scrubbed. Stored task results and delivered history are immutable.
async function guardEvidence(client: PoolClient, items: Row[]) {
  const stale: string[] = [];
  for (const item of items) {
    if (
      ['succeeded', 'waiting_input'].includes(item.status) &&
      item.result &&
      !(await currentEvidence(client, item.result))
    )
      stale.push(item.task_id);
  }
  if (!stale.length) return;
  const affected = descendants(items, stale, (t) => t.plan.type !== 'consultation');
  for (const item of items)
    if (affected.includes(item.task_id) && item.result)
      item.result = { answer: '相关资料已更新，请重新查询。', feedback: 'feedback', sources: [] };
}

export async function completedTaskAnswer(client: PoolClient, id: string) {
  const items = await rows(client, id);
  await guardEvidence(client, items);
  const completed = items.filter((row) => row.status === 'succeeded');
  if (!completed.length) return;
  const visible = await previouslyPublished(client, id, completed);
  if (visible.length) return aggregate(visible, visibleCount(items));
}

// All callers hold the parent lock. A pause prompt is an available result while the
// consultation is waiting. Its eventual receipt replaces that slot in the same answer.
export async function publishTaskProgress(
  client: PoolClient,
  id: string,
  now: Date,
  items?: Row[],
  retryStarted = false,
) {
  const ordered = items ?? (await rows(client, id));
  const waiting = ordered.filter((t) => t.status === 'waiting_input').map((t) => t.task_id);
  if (waiting.length) {
    const paused = descendants(ordered, waiting, (t) => t.status === 'queued').filter((taskId) =>
      ordered.some((t) => t.task_id === taskId && t.status === 'queued' && t.response_deadline_at),
    );
    if (paused.length)
      await client.query(
        'UPDATE app.workflow_tasks SET response_deadline_at=NULL WHERE run_id=$1 AND task_id=ANY($2::text[])',
        [id, paused],
      );
  }
  await guardEvidence(client, ordered);
  // A hidden lookup cannot publish its private answer. The visible question
  // receives a prompt while its task remains queued and unclaimable.
  const projected = ordered.map((row): Row => {
    if (
      row.status !== 'queued' ||
      !userFacing(row) ||
      !ordered.some(
        (parent) =>
          parent.clarification &&
          parent.status === 'waiting_input' &&
          parent.plan.visibility === 'internal' &&
          row.plan.dependsOn.includes(parent.task_id),
      )
    )
      return row;
    return {
      ...row,
      status: 'waiting_input',
      result: { answer: '请在下方选择要核对的对象。', sources: [], feedback: 'feedback' },
    };
  });
  const visible = await previouslyPublished(client, id, projected);
  async function preview(taskId: string | null) {
    const answer = aggregate(visible, visibleCount(ordered));
    await workflowEvent(
      client,
      id,
      {
        type:
          answer.feedback === 'feedback'
            ? 'answer.preview.feedback'
            : answer.feedback === 'no_evidence'
              ? 'answer.preview.no_evidence'
              : 'answer.preview',
        taskId,
        message: answer.answer,
      },
      now,
    );
  }
  if (retryStarted && visible.length) await preview(null);
  for (const row of projected) {
    if (row.published || !userFacing(row) || !displayable(row)) continue;
    if (!visible.includes(row)) visible.push(row);
    await preview(row.task_id);
    await client.query(
      'UPDATE app.workflow_tasks SET published=true WHERE run_id=$1 AND task_id=$2',
      [id, row.task_id],
    );
    row.published = true;
  }
  return visible;
}
export type TaskFailure = { code: string; message: string };
type Bindings = {
  transaction: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>;
  savePending: (
    client: PoolClient,
    id: string,
    conversationId: string,
    answer: AgentAnswer,
    now: Date,
    revise: boolean,
  ) => Promise<void>;
  finalize: (
    client: PoolClient,
    id: string,
    conversationId: string,
    answer: AgentAnswer,
    now: Date,
    failure: TaskFailure | null,
  ) => Promise<void>;
};
export function createTaskRepository({ transaction, finalize, savePending }: Bindings) {
  async function resolve(
    client: PoolClient,
    run: Run,
    now: Date,
    timeout = false,
    retryStarted = false,
  ) {
    const items = await rows(client, run.id);
    if (!items.length) return;
    const byId = new Map(items.map((t) => [t.task_id, t]));
    // Transitive failure propagation; at most five nodes per plan.
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of items) {
        if (
          row.status !== 'queued' ||
          !row.plan.dependsOn.some((d) => ['failed', 'blocked'].includes(byId.get(d)!.status))
        )
          continue;
        await client.query(
          "UPDATE app.workflow_tasks SET status='blocked' WHERE run_id=$1 AND task_id=$2",
          [run.id, row.task_id],
        );
        row.status = 'blocked';
        changed = true;
      }
    }
    // Resolve a conditional leaf under the same parent lock as its final
    // prerequisite. A technical failure remains blocked and can be retried.
    for (const row of items) {
      const when = row.plan.runWhen;
      if (
        row.status !== 'queued' ||
        !when ||
        !row.plan.dependsOn.every((id) => byId.get(id)?.status === 'succeeded')
      )
        continue;
      if (conditionMet(row.plan, byId.get(when.task)?.result)) continue;
      await client.query(
        "UPDATE app.workflow_tasks SET status='skipped',response_deadline_at=NULL,result=$3::jsonb WHERE run_id=$1 AND task_id=$2",
        [run.id, row.task_id, JSON.stringify({ reason: 'condition_not_met', task: when.task })],
      );
      row.status = 'skipped';
    }
    const visible = await publishTaskProgress(client, run.id, now, items, retryStarted);
    if (!items.every(terminal)) {
      // The form's interrupt is managed exclusively by FormRepository. Wait
      // for independent work to settle before freeing the conversation slot.
      const questions = items.filter((t) => t.status === 'waiting_input' && t.clarification);
      if (
        !questions.length ||
        items.some((t) => t.status === 'waiting_input' && t.plan.type === 'consultation')
      )
        return;
      const paused = new Set(
        descendants(
          items,
          questions.map((t) => t.task_id),
          (t) => t.status === 'queued',
        ),
      );
      if (!items.every((t) => terminal(t) || paused.has(t.task_id))) return;
      const answer = aggregate(visible, visibleCount(items));
      if (!answer.answer) throw new Error('Missing public clarification prompt');
      await savePending(client, run.id, run.conversation_id, answer, now, true);
      await client.query(
        "UPDATE app.workflow_runs SET status='waiting_input', interrupt_id=NULL, pending_resume=NULL, response_deadline_at=NULL,lease_token=NULL,lease_until=NULL WHERE id=$1",
        [run.id],
      );
      await workflowEvent(
        client,
        run.id,
        { type: 'run.waiting_input', taskId: null, message: '请在对应问题下选择查询对象。' },
        now,
      );
      return;
    }
    let failure: TaskFailure | null = null;
    if (items.some((t) => t.status === 'failed')) {
      failure = timeout
        ? { code: 'RUN_TIMEOUT', message: '部分任务未能及时完成。' }
        : {
            code: run.chat_follow_up ? 'CHAT_QUESTION_FAILED' : 'TASK_FAILED',
            message: '部分任务未能完成。',
          };
      const failedForm = items.find((t) => t.plan.type === 'consultation' && t.status === 'failed');
      if (failedForm?.result?.errorCode === 'FORM_ALREADY_OPEN') {
        failure = { code: failedForm.result.errorCode, message: failedForm.result.answer };
      } else if (failedForm) {
        const open = await client.query(
          "SELECT id FROM app.form_drafts WHERE run_id=$1 AND status IN ('collecting','ready')",
          [run.id],
        );
        if (open.rowCount)
          failure = {
            code: 'FORM_RECOVERY_PAUSED',
            message: '预约处理暂时中断，草稿已保留，可以重试原操作或取消草稿。',
          };
      }
    }
    await finalize(
      client,
      run.id,
      run.conversation_id,
      aggregate(visible, visibleCount(items)),
      now,
      failure,
    );
  }
  async function recordFailure(
    client: PoolClient,
    run: Run,
    task: Row,
    formConflict?: 'FORM_ALREADY_OPEN',
  ) {
    // A receipt can commit before its graph/checkpoint or worker response.
    const receipt =
      task.plan.type === 'consultation'
        ? (
            await client.query<{ reference: string }>(
              'SELECT c.reference FROM app.consultations c JOIN app.form_drafts d ON d.id=c.draft_id WHERE d.run_id=$1',
              [run.id],
            )
          ).rows[0]
        : undefined;
    const result = receipt
      ? { answer: `咨询预约已保存，回执编号：${receipt.reference}。`, sources: [] }
      : formConflict && task.plan.type === 'consultation'
        ? {
            answer: '当前会话已有待完成咨询，请继续原表单或先取消。',
            sources: [],
            feedback: 'feedback',
            errorCode: formConflict,
          }
        : null;
    await client.query(
      'UPDATE app.workflow_tasks SET status=$3,result=$4::jsonb,published=false,lease_token=NULL,lease_until=NULL WHERE run_id=$1 AND task_id=$2',
      [
        run.id,
        task.task_id,
        receipt ? 'succeeded' : 'failed',
        result ? JSON.stringify(result) : null,
      ],
    );
    return receipt ? 'succeeded' : 'failed';
  }
  async function fenced<T>(
    id: string,
    taskId: string,
    token: string,
    now: Date,
    work: (client: PoolClient, run: Run, row: Row) => Promise<T>,
  ) {
    return transaction(async (client) => {
      const run = await parent(client, id);
      if (!run) return false;
      const row = (
        await client.query<Row>(
          `SELECT * FROM app.workflow_tasks WHERE run_id=$1 AND task_id=$2 AND status='running'
        AND lease_token=$3 AND lease_until>$4 AND (response_deadline_at IS NULL OR response_deadline_at>$4
          OR (plan->>'type'='consultation' AND $5))`,
          [id, taskId, token, now, run.pending_resume != null],
        )
      ).rows[0];
      if (!row) return false;
      return work(client, run, row);
    });
  }
  async function expireTasks(client: PoolClient, id: string, now: Date) {
    // expireResponses already holds this same parent lock, including for legacy runs.
    const run = await parent(client, id);
    const items = await rows(client, id);
    if (!items.length) return false;
    if (!run) return true;
    const byId = new Map(items.map((t) => [t.task_id, t]));
    const expired = items.filter(
      (t) =>
        t.status === 'waiting_input' &&
        t.clarification &&
        Date.parse(t.clarification.expiresAt) <= +now,
    );
    if (expired.length) {
      // Do not convert expiry into missing policy evidence or open a form.
      const affected = descendants(
        items,
        expired.map((t) => t.task_id),
        (t) => t.status === 'queued',
      );
      for (const taskId of affected) {
        const task = byId.get(taskId)!;
        const display = task.plan.visibility !== 'internal' && task.plan.type !== 'consultation';
        await client.query(
          "UPDATE app.workflow_tasks SET status='skipped',clarification=NULL,result=$3::jsonb,response_deadline_at=NULL,published=false WHERE run_id=$1 AND task_id=$2",
          [
            id,
            taskId,
            JSON.stringify(
              display
                ? { answer: '选项已过期，请重新查询。', sources: [], feedback: 'feedback' }
                : { reason: 'selection_expired' },
            ),
          ],
        );
        task.status = 'skipped';
      }
    }
    const order = orderedFormTasks({ tasks: items.map((t) => t.plan) });
    for (const plan of order) {
      const task = byId.get(plan.taskId)!;
      if (
        task.status === 'queued' &&
        plan.dependsOn.some((id) => ['failed', 'blocked'].includes(byId.get(id)!.status))
      ) {
        // resolve() persists these blocked descendants after all roots are settled.
        task.status = 'blocked';
        continue;
      }
      if (
        (task.status === 'running' || task.status === 'queued') &&
        task.response_deadline_at &&
        task.response_deadline_at <= now &&
        !(task.plan.type === 'consultation' && run.pending_resume != null)
      )
        task.status = await recordFailure(client, run, task);
    }
    await resolve(client, run, now, true);
    return true;
  }
  function dispatchTasks(id: string, token: string, tasks: FormTask[], now: Date) {
    const plan = orderedFormTasks({ tasks }, 5, 'generated');
    return transaction(async (client) => {
      if (
        plan.some((task) => task.schemaVersion !== undefined) &&
        !(await permitVersionedDispatch(client))
      )
        return false;
      const run = (
        await client.query<Run>(
          `SELECT ${parentColumns} FROM app.workflow_runs r WHERE r.id=$1 AND r.status='running'
        AND r.lease_token=$2 AND r.lease_until>$3 AND (r.response_deadline_at IS NULL OR r.response_deadline_at>$3) FOR UPDATE OF r`,
          [id, token, now],
        )
      ).rows[0];
      if (
        !run ||
        run.pending_resume != null ||
        plan.some((t) => !consultationPermitted(run.input, t)) ||
        (run.execution_mode === 'read_only' && plan.some((t) => t.type === 'consultation'))
      )
        return false;
      for (const [index, task] of plan.entries()) {
        await client.query(
          'INSERT INTO app.workflow_tasks (run_id,task_id,display_order,plan,checkpoint_id,response_deadline_at) VALUES ($1,$2,$3,$4::jsonb,$5,$6)',
          [id, task.taskId, index, JSON.stringify(task), randomUUID(), run.response_deadline_at],
        );
      }
      await client.query(
        'UPDATE app.workflow_runs SET lease_token=NULL,lease_until=NULL WHERE id=$1',
        [id],
      );
      await workflowEvent(
        client,
        id,
        {
          type: 'plan.ready',
          message: plan.some((t) => t.visibility === 'internal' || t.runWhen)
            ? '已安排查询。'
            : `已安排 ${plan.length} 项任务。`,
          taskId: null,
        },
        now,
      );
      return true;
    });
  }
  async function claimTask(now: Date, leaseSeconds: number): Promise<ClaimedTask | null> {
    const maximum = integerSetting(process.env, 'MAX_TOOL_CALLS_PER_RUN', 8, 8);
    return transaction(async (client) => {
      for (let scan = 0; scan < 10; scan++) {
        // SKIP LOCKED is on the parent only for the duration of claim. It serializes
        // per-run concurrency/budget decisions without pinning a session during I/O.
        const candidate = (
          await client.query<{ id: string }>(
            `WITH candidates AS (
              SELECT t.run_id FROM app.workflow_tasks t JOIN app.workflow_runs p ON p.id=t.run_id
              WHERE t.status IN ('queued','running') AND (t.status='queued' OR t.lease_until<=$1)
                AND (t.response_deadline_at IS NULL OR t.response_deadline_at>$1
                  OR (t.plan->>'type'='consultation' AND p.pending_resume IS NOT NULL))
                AND NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(t.plan->'dependsOn') dep(id)
                  JOIN app.workflow_tasks predecessor ON predecessor.run_id=t.run_id AND predecessor.task_id=dep.id
                  WHERE predecessor.status<>'succeeded')
              UNION ALL
              SELECT p.id FROM app.workflow_runs p
              WHERE p.status='queued' AND p.pending_resume IS NOT NULL AND EXISTS (
                SELECT 1 FROM app.workflow_tasks t WHERE t.run_id=p.id AND t.status='waiting_input' AND t.plan->>'type'='consultation'))
            SELECT r.id FROM app.workflow_runs r WHERE ${active} AND r.id IN (SELECT run_id FROM candidates)
              AND (SELECT count(*) FROM app.workflow_tasks t WHERE t.run_id=r.id AND t.status='running' AND t.lease_until>$1)<2
          ORDER BY r.created_at,r.id FOR UPDATE OF r SKIP LOCKED LIMIT 1`,
            [now],
          )
        ).rows[0];
        if (!candidate) return null;
        const run = await parent(client, candidate.id);
        if (!run) continue;
        const items = await rows(client, run.id);
        if (
          items.filter((t) => t.status === 'running' && t.lease_until && t.lease_until > now)
            .length >= 2
        )
          continue;
        const resume =
          run.pending_resume != null && run.status === 'queued'
            ? items.find((t) => t.status === 'waiting_input' && t.plan.type === 'consultation')
            : undefined;
        const task =
          resume ??
          items.find(
            (t) =>
              (t.status === 'queued' ||
                (t.status === 'running' && t.lease_until && t.lease_until <= now)) &&
              (!t.response_deadline_at ||
                t.response_deadline_at > now ||
                (t.plan.type === 'consultation' && run.pending_resume != null)) &&
              t.plan.dependsOn.every(
                (dep) => items.find((p) => p.task_id === dep)?.status === 'succeeded',
              ),
          );
        if (!task) continue;
        const when = task.plan.runWhen;
        if (when && !conditionMet(task.plan, items.find((t) => t.task_id === when.task)?.result)) {
          await resolve(client, run, now);
          continue;
        }
        if (!resume && task.plan.dependsOn.length) {
          const inputs = new Set(task.plan.dependsOn);
          for (let i = 0; i < items.length; i++)
            for (const t of items)
              if (inputs.has(t.task_id)) for (const dep of t.plan.dependsOn) inputs.add(dep);
          let valid = true;
          for (const t of items)
            if (inputs.has(t.task_id) && t.result && !(await currentEvidence(client, t.result)))
              valid = false;
          if (!valid) {
            await recordFailure(client, run, task);
            await resolve(client, run, now);
            continue;
          }
        }
        const attempt = resume ? 1 : task.attempts + 1;
        // Consultation resumes are user-authorized operations, separate from tool retries.
        const tool = ['knowledge', 'auction', 'synthesis'].includes(task.plan.type);
        if (attempt > 3 || (tool && run.task_tool_calls >= maximum)) {
          await recordFailure(client, run, task);
          await resolve(client, run, now);
          continue;
        }
        const deadline = resume ? run.response_deadline_at : task.response_deadline_at;
        const token = randomUUID();
        await client.query(
          `UPDATE app.workflow_tasks SET status='running',attempts=$3,lease_token=$4,lease_until=$5,response_deadline_at=$6
          WHERE run_id=$1 AND task_id=$2`,
          [
            run.id,
            task.task_id,
            attempt,
            token,
            new Date(now.getTime() + leaseSeconds * 1000),
            deadline,
          ],
        );
        if (resume) {
          await client.query("UPDATE app.workflow_runs SET status='running' WHERE id=$1", [run.id]);
          const delayed = descendants(items, [resume.task_id], (t) => t.status === 'queued');
          await client.query(
            "UPDATE app.workflow_tasks SET response_deadline_at=$3 WHERE run_id=$1 AND task_id=ANY($2::text[]) AND status='queued' AND response_deadline_at IS NULL",
            [run.id, delayed, deadline],
          );
        }
        if (tool)
          await client.query(
            'UPDATE app.workflow_runs SET task_tool_calls=task_tool_calls+1 WHERE id=$1',
            [run.id],
          );
        await workflowEvent(
          client,
          run.id,
          {
            type: 'task.started',
            taskId: task.plan.visibility === 'internal' ? null : task.task_id,
            message:
              task.plan.visibility === 'internal' ? '正在核对适用范围。' : '正在处理这项问题。',
          },
          now,
        );
        const dependencies = task.plan.dependsOn.map((dep) => {
          const row = items.find((t) => t.task_id === dep)!;
          const result = taskAnswerSchema.parse(row.result);
          if ('schemaVersion' in result && result.taskId !== dep)
            throw new Error('Invalid stored task identity');
          return { ...result, taskId: dep, question: row.plan.question };
        });
        const command =
          task.plan.type === 'consultation' && run.pending_resume != null
            ? resumeFormSchema.parse(run.pending_resume)
            : null;
        return {
          runId: run.id,
          conversationId: run.conversation_id,
          executionMode: run.execution_mode,
          graphVersion: 'agent-v2',
          input: run.input,
          history: run.history,
          leaseToken: token,
          attempt,
          checkpointId: task.checkpoint_id,
          task: task.plan,
          dependencies,
          resume: command,
          ...(run.chat_follow_up ? { chatFollowUp: true } : {}),
          ...(deadline ? { responseDeadlineAt: deadline } : {}),
        };
      }
      return null;
    });
  }
  // Reconstruct the proposed dependency from the persisted plan. A worker
  // may report a missing field but never provides a tool or arbitrary plan.
  function requestDependency(
    id: string,
    taskId: string,
    token: string,
    request: DependencyRequest,
    now: Date,
  ) {
    const validated = dependencySchema.safeParse(request);
    if (!validated.success) return Promise.resolve(false);
    const need = validated.data;
    return fenced(id, taskId, token, now, async (client, run, row) => {
      if (row.plan.schemaVersion !== 2 || row.plan.planRevision) return false;
      const items = await rows(client, id);
      const maximum = integerSetting(process.env, 'MAX_TASKS_PER_MESSAGE', 5, 5);
      const tools = integerSetting(process.env, 'MAX_TOOL_CALLS_PER_RUN', 8, 8);
      const plan = { ...row.plan };
      let lookup: FormTask;
      let reusable: Row | undefined;
      const freshId = 'dep_' + randomUUID().replaceAll('-', '');
      if (need.target === 'auction') {
        const scope = plan.scopeLookup;
        if (plan.type !== 'knowledge' || !scope || plan.dependsOn.length) return false;
        delete plan.scopeLookup;
        lookup = {
          taskId: freshId,
          type: 'auction',
          schemaVersion: 2,
          visibility: 'internal',
          dependsOn: [],
          question: '核对专场 ' + scope.q,
          arguments: {
            ...scope,
            intent: 'session_detail',
            city: null,
            category: null,
            status: null,
            dateFrom: null,
            dateTo: null,
            recommend: false,
          },
        };
        reusable = items.find((t) => {
          const a = t.plan.arguments;
          return (
            t.plan.type === 'auction' &&
            t.plan.schemaVersion === 2 &&
            !t.plan.dependsOn.length &&
            !t.plan.selectedEvent &&
            !t.plan.selectedSession &&
            !t.plan.selectedLot &&
            a.intent === 'session_detail' &&
            a.q === scope.q &&
            (a.eventQuery ?? null) === scope.eventQuery &&
            !a.city &&
            !a.category &&
            !a.subject &&
            !a.dateFrom &&
            !a.dateTo &&
            !a.endedBy &&
            !a.status &&
            !a.lot &&
            !a.recommend &&
            (!a.page || a.page === 1)
          );
        });
      } else {
        const spec = plan.combine;
        if (
          plan.type !== 'synthesis' ||
          !spec ||
          spec.policy ||
          spec.catalogue !== need.fromTask ||
          plan.dependsOn.length !== 1 ||
          plan.dependsOn[0] !== need.fromTask
        )
          return false;
        const source = items.find((t) => t.task_id === need.fromTask);
        if (
          source?.status !== 'succeeded' ||
          source.plan.type !== 'auction' ||
          !source.plan.arguments.lot ||
          !source.result
        )
          return false;
        if (!(await currentEvidence(client, source.result))) {
          // Evidence can be withdrawn after claim. End this lease in the same
          // transaction, without creating a child or delaying other branches.
          await recordFailure(client, run, row);
          await resolve(client, run, now);
          return true;
        }
        lookup = eligibilityTask(freshId, spec.catalogue, spec.channel, plan.arguments);
        reusable = items.find(
          (t) =>
            t.plan.type === 'knowledge' &&
            t.plan.schemaVersion === 2 &&
            t.plan.dependsOn.length === 1 &&
            t.plan.dependsOn[0] === need.fromTask &&
            t.plan.question === lookup.question,
        );
      }
      if (
        reusable &&
        !['queued', 'running', 'succeeded', 'waiting_input'].includes(reusable.status)
      )
        reusable = undefined;
      // Every new edge is checked before inserting anything. Reaching the
      // requester from the proposed parent would create a transitive cycle.
      const cyclic = descendants(items, [taskId], () => true);
      const refused =
        cyclic.includes(reusable?.task_id ?? lookup.taskId) ||
        lookup.dependsOn.some((x) => cyclic.includes(x)) ||
        (!reusable && items.length >= maximum) ||
        run.task_tool_calls + 1 + (reusable?.status === 'succeeded' ? 0 : 1) > tools ||
        run.runtime_tool_calls +
          (reusable?.status === 'succeeded' ? 0 : need.target === 'auction' ? 3 : 1) +
          (need.target === 'auction' ? 1 : 0) >
          24 ||
        (row.response_deadline_at && +row.response_deadline_at - +now < 600);
      plan.planRevision = Math.max(1, ...items.map((t) => t.plan.planRevision ?? 1)) + 1;
      if (refused) {
        if (plan.type === 'knowledge') plan.type = 'clarify';
      } else {
        const next = reusable?.task_id ?? lookup.taskId;
        plan.dependsOn = [...plan.dependsOn, next];
        if (need.target === 'auction')
          plan.bindings = [{ fromTask: next, as: 'scope', select: 'sessionScopes' }];
        else plan.combine = { ...plan.combine!, policy: next };
      }
      const creating = !refused && !reusable;
      orderedFormTasks(
        {
          tasks: [
            ...items.map((t) => (t.task_id === taskId ? plan : t.plan)),
            ...(creating ? [lookup] : []),
          ],
        },
        5,
      );
      if (creating)
        await client.query(
          'INSERT INTO app.workflow_tasks (run_id,task_id,display_order,plan,checkpoint_id,response_deadline_at) VALUES ($1,$2,$3,$4::jsonb,$5,$6)',
          [
            id,
            lookup.taskId,
            items.length,
            JSON.stringify(lookup),
            randomUUID(),
            row.response_deadline_at,
          ],
        );
      await client.query(
        "UPDATE app.workflow_tasks SET status='queued',plan=$3::jsonb, attempts=0,lease_token=NULL,lease_until=NULL WHERE run_id=$1 AND task_id=$2",
        [id, taskId, JSON.stringify(plan)],
      );
      await workflowEvent(
        client,
        id,
        {
          type: 'plan.ready',
          message: refused ? '需要进一步确认查询范围。' : '正在核对适用范围。',
          taskId: null,
        },
        now,
      );
      // A reused dependency can already be waiting for a choice.
      if (reusable?.status === 'waiting_input') await resolve(client, run, now);
      return true;
    });
  }
  function requestScope(id: string, taskId: string, token: string, now: Date) {
    return requestDependency(id, taskId, token, sessionRequest, now);
  }
  function completeTask(id: string, taskId: string, token: string, answer: AgentAnswer, now: Date) {
    const proof = 'synthesisChoices' in answer ? synthesisReplySchema.parse(answer) : undefined;
    const parsed = taskAnswerSchema.parse(
      proof
        ? {
            answer: proof.answer,
            sources: proof.sources,
            ...(proof.feedback && { feedback: proof.feedback }),
          }
        : answer,
    );
    return fenced(id, taskId, token, now, async (client, run, row) => {
      if ((row.plan.type === 'synthesis') !== !!proof)
        throw Error('Missing or unexpected synthesis decision');
      if (proof) {
        const upstream = await rows(client, id);
        const inputs = row.plan.dependsOn.map((dep) => {
          const source = upstream.find((t) => t.task_id === dep && t.status === 'succeeded');
          if (!source?.result) throw Error('Missing synthesis input');
          return { ...source.result, question: source.plan.question, taskId: source.task_id };
        });
        const expected = synthesize(row.plan, inputs, proof.synthesisChoices);
        if (!isDeepStrictEqual(expected, proof)) throw Error('Unverified synthesis result');
      }
      const domain =
        row.plan.schemaVersion === 2 && ['auction', 'knowledge'].includes(row.plan.type);
      if (
        domain !== 'schemaVersion' in parsed ||
        ('schemaVersion' in parsed &&
          (parsed.taskId !== taskId ||
            (row.plan.type === 'knowledge'
              ? parsed.data.kind !== 'policy'
              : row.plan.arguments.intent === 'events'
                ? parsed.data.kind !== 'event_list'
                : parsed.data.kind !== 'session_list' &&
                  !(
                    row.plan.arguments.eventQuery &&
                    parsed.data.kind === 'event_list' &&
                    (parsed.outcome === 'need_clarification' || parsed.outcome === 'no_match')
                  ))))
      )
        throw new Error('Task result does not match its plan');
      if ('schemaVersion' in parsed && parsed.data.kind === 'policy') {
        const bindings = row.plan.bindings ?? [];
        const upstream = bindings.length ? await rows(client, id) : [];
        if (
          !matchesPolicyScopes(
            parsed.data,
            bindings,
            (key) => upstream.find((t) => t.task_id === key && t.status === 'succeeded')?.result,
          )
        )
          throw new Error('Policy scope does not match its dependencies');
      }
      const choice = newChoices(id, row.plan, parsed, row.choice_version + 1, now);
      if (choice && row.plan.visibility === 'internal') {
        const target = (await rows(client, id)).find(
          (t) =>
            t.plan.visibility !== 'internal' &&
            ['knowledge', 'synthesis'].includes(t.plan.type) &&
            t.plan.dependsOn.includes(taskId),
        );
        choice.question = target?.plan.question ?? '请选择要查询的拍卖场次';
      }
      await client.query(
        "UPDATE app.workflow_tasks SET status=CASE WHEN $4::jsonb IS NULL THEN 'succeeded' ELSE 'waiting_input' END, result=$3::jsonb,published=false,lease_token=NULL,lease_until=NULL,response_deadline_at=NULL,clarification=$4::jsonb,choice_version=choice_version+1 WHERE run_id=$1 AND task_id=$2",
        [id, taskId, JSON.stringify(parsed), choice ? JSON.stringify(choice) : null],
      );
      if (row.plan.type === 'consultation' && run.pending_resume != null)
        await client.query('UPDATE app.workflow_runs SET pending_resume=NULL WHERE id=$1', [id]);
      if (!choice)
        await workflowEvent(
          client,
          id,
          {
            type: 'task.completed',
            taskId: row.plan.visibility === 'internal' ? null : taskId,
            message: '这项问题已处理。',
          },
          now,
        );
      await resolve(client, run, now);
      return true;
    });
  }
  function failTask(
    id: string,
    taskId: string,
    token: string,
    retryable: boolean,
    now: Date,
    formConflict?: 'FORM_ALREADY_OPEN',
  ) {
    return fenced(id, taskId, token, now, async (client, run, row) => {
      if (retryable && row.attempts < 2) {
        await client.query(
          "UPDATE app.workflow_tasks SET status='queued',lease_token=NULL,lease_until=NULL WHERE run_id=$1 AND task_id=$2",
          [id, taskId],
        );
      } else {
        await recordFailure(client, run, row, formConflict);
        await resolve(client, run, now);
      }
      return true;
    });
  }
  function heartbeatTask(
    id: string,
    taskId: string,
    token: string,
    now: Date,
    leaseSeconds: number,
  ) {
    return fenced(id, taskId, token, now, async (client) => {
      await client.query(
        'UPDATE app.workflow_tasks SET lease_until=$3 WHERE run_id=$1 AND task_id=$2',
        [id, taskId, new Date(now.getTime() + leaseSeconds * 1000)],
      );
      return true;
    });
  }
  async function retryTasks(
    client: PoolClient,
    id: string,
    deadline: Date,
    taskId: string | undefined,
    form: boolean,
  ) {
    const items = await rows(client, id);
    if (!items.length) return null;
    const retry = items.filter(
      (t) =>
        t.status === 'failed' &&
        (form ? t.plan.type === 'consultation' : t.plan.type !== 'consultation') &&
        (!taskId || t.task_id === taskId),
    );
    if (!retry.length) return false;
    // Reset only blocked descendants of the selected failed tasks. Successful siblings
    // and their sources stay immutable. resolve() blocks any still-failed dependencies.
    const selected = descendants(
      items,
      retry.map((t) => t.task_id),
      (t) => t.status === 'blocked',
    );
    await client.query(
      `UPDATE app.workflow_tasks SET status='queued',attempts=0,result=NULL,published=false,
      response_deadline_at=$3,lease_token=NULL,lease_until=NULL
      WHERE run_id=$1 AND task_id=ANY($2::text[])`,
      [id, selected, deadline],
    );
    return true;
  }
  async function refreshTaskProgress(client: PoolClient, id: string, now: Date) {
    const run = await parent(client, id);
    if (run) await resolve(client, run, now, false, true);
  }
  return {
    dispatchTasks,
    requestScope,
    requestDependency,
    claimTask,
    completeTask,
    failTask,
    heartbeatTask,
    expireTasks,
    retryTasks,
    refreshTaskProgress,
  };
}
