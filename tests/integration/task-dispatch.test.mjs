import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWorkflowRepository } from '../../apps/api/dist/repositories/workflow-repository.js';
import { createFormRepository } from '../../apps/api/dist/repositories/form-repository.js';
import { createLazyPool } from '../../apps/api/dist/db/pool.js';
import { isolatedDatabase } from '../e2e/support/isolated-database.mjs';

const requireApi = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { drizzle } = requireApi('drizzle-orm/node-postgres');
const { migrate } = requireApi('drizzle-orm/node-postgres/migrator');

const url = isolatedDatabase(process.env.GARD_E2E_DATABASE_URL);
const db = createLazyPool(() => url);
const other = createLazyPool(() => url);
const owner = createWorkflowRepository(db);
const successor = createWorkflowRepository(other);
const sql = db.get();
before(async () => {
  const isEmpty = await sql.query("SELECT to_regnamespace('app') IS NULL AS empty");
  assert.equal(isEmpty.rows[0].empty, true, 'requires a fresh isolated database');
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL('../../apps/api/drizzle/', import.meta.url)),
  });
});
after(async () => {
  await Promise.all([owner.close(), successor.close()]);
});
const task = (taskId, dependsOn) => ({
  taskId,
  dependsOn,
  type: 'knowledge',
  question: '问题' + taskId,
  arguments: {
    q: null,
    city: null,
    category: null,
    status: null,
    dateFrom: null,
    dateTo: null,
    recommend: false,
  },
});
async function dispatch(planTasks, now) {
  const [visitor, conversation, message, run] = Array.from({ length: 4 }, () => randomUUID());
  await sql.query('INSERT INTO app.visitors(id,created_at) VALUES ($1,$2)', [visitor, now]);
  await sql.query(
    "INSERT INTO app.conversations(id, visitor_id, client_conversation_id,title,created_at,updated_at,message_count,next_sequence) VALUES ($1,$2,$3,'fixture',$4,$4,1,2)",
    [conversation, visitor, randomUUID(), now],
  );
  await sql.query(
    "INSERT INTO app.messages(id,conversation_id,role,content,sequence,created_at) VALUES ($1,$2,'user','fixture',1,$3)",
    [message, conversation, now],
  );
  await sql.query(
    "INSERT INTO app.workflow_runs(id,conversation_id,user_message_id,input,created_at,updated_at,response_deadline_at) VALUES ($1,$2,$3,'fixture',$4,$4,$5)",
    [run, conversation, message, now, new Date(+now + 30_000)],
  );
  const digest = randomUUID();
  await sql.query(
    'INSERT INTO app.visitor_sessions(token_digest,visitor_id,created_at,expires_at) VALUES ($1,$2,$3,$4)',
    [digest, visitor, now, new Date(+now + 60_000)],
  );
  const plan = await owner.claim(now, 5);
  assert.equal(plan.runId, run);
  assert.equal(await owner.dispatchTasks(run, plan.leaseToken, planTasks, now), true);
  return { run, digest };
}
test('reclaims an expired task, fences all writes by the old worker, and publishes the dependent answer once', async () => {
  const now = new Date();
  const later = new Date(+now + 1_001);
  const { run } = await dispatch([task('A', []), task('B', ['A'])], now);
  const original = await owner.claimTask(now, 1);
  assert.equal(original.task.taskId, 'A');
  assert.equal(await successor.claimTask(now, 5), null);
  const replacement = await successor.claimTask(later, 5);
  assert.equal(replacement.task.taskId, 'A');
  assert.notEqual(replacement.leaseToken, original.leaseToken);
  assert.equal(replacement.attempt, original.attempt + 1);
  const stale = { answer: '来自过期持有者', sources: [] };
  assert.equal(await owner.heartbeatTask(run, 'A', original.leaseToken, later, 10), false);
  assert.equal(await owner.completeTask(run, 'A', original.leaseToken, stale, later), false);
  assert.equal(await owner.failTask(run, 'A', original.leaseToken, true, later), false);
  assert.equal(
    await successor.claimTask(later, 5),
    null,
    'B must wait for the successor to commit A',
  );
  const current = { answer: '接管成功', sources: [] };
  assert.equal(
    await successor.completeTask(run, 'A', replacement.leaseToken, current, later),
    true,
  );
  const b = await owner.claimTask(later, 5);
  assert.equal(b.task.taskId, 'B');
  assert.deepEqual(
    b.dependencies.map(({ taskId, answer }) => ({ taskId, answer })),
    [{ taskId: 'A', answer: current.answer }],
  );
  assert.equal(
    await owner.completeTask(run, 'B', b.leaseToken, { answer: '乙查询成功', sources: [] }, later),
    true,
  );
  assert.equal(
    await successor.completeTask(
      run,
      'B',
      b.leaseToken,
      { answer: '不应重复', sources: [] },
      later,
    ),
    false,
  );
  const messages = await sql.query(
    "SELECT content FROM app.messages WHERE role='assistant' AND run_id=$1",
    [run],
  );
  assert.equal(messages.rowCount, 1);
  assert.match(messages.rows[0].content, /接管成功[\s\S]*乙查询成功/);
  assert.doesNotMatch(messages.rows[0].content, /来自过期持有者|不应重复/);
  assert.equal(
    (
      await sql.query(
        "SELECT COUNT(*)::int AS count FROM app.run_events WHERE run_id=$1 AND type='run.completed'",
        [run],
      )
    ).rows[0].count,
    1,
  );
  assert.equal(await owner.claim(later, 5), null);
  assert.equal(await owner.claimTask(later, 5), null);
});
test('retrying a prerequisite and its blocked descendants preserves first publication order', async () => {
  const now = new Date();
  const { run, digest } = await dispatch([task('C', ['A']), task('B', []), task('A', [])], now);
  const first = await owner.claimTask(now, 5);
  const second = await successor.claimTask(now, 5);
  assert.deepEqual([first.task.taskId, second.task.taskId], ['B', 'A']);
  await owner.completeTask(run, 'B', first.leaseToken, { answer: '保留乙', sources: [] }, now);
  const previews = async () =>
    (
      await sql.query(
        "SELECT task_id,message FROM app.run_events WHERE run_id=$1 AND type LIKE 'answer.preview%' ORDER BY seq",
        [run],
      )
    ).rows;
  const early = await previews();
  assert.deepEqual(
    early.map((event) => event.task_id),
    ['B'],
  );
  assert.match(early[0].message, /保留乙/);
  await successor.failTask(run, 'A', second.leaseToken, false, now);
  const firstPublication = (await previews()).map((event) => event.task_id);
  assert.equal(firstPublication[0], 'B');
  assert.deepEqual([...firstPublication].sort(), ['A', 'B', 'C']);
  const state = async () =>
    (
      await sql.query(
        'SELECT task_id,status,attempts FROM app.workflow_tasks WHERE run_id=$1 ORDER BY task_id',
        [run],
      )
    ).rows;
  assert.deepEqual(await state(), [
    { task_id: 'A', status: 'failed', attempts: 1 },
    { task_id: 'B', status: 'succeeded', attempts: 1 },
    { task_id: 'C', status: 'blocked', attempts: 0 },
  ]);
  await owner.retryQuestion(digest, run, randomUUID(), now, 'A');
  const a = await owner.claimTask(now, 5);
  assert.equal(a.task.taskId, 'A');
  await owner.completeTask(run, 'A', a.leaseToken, { answer: '修正甲', sources: [] }, now);
  const c = await successor.claimTask(now, 5);
  assert.equal(c.task.taskId, 'C');
  await successor.completeTask(run, 'C', c.leaseToken, { answer: '完成丙', sources: [] }, now);
  const result = await sql.query(
    "SELECT content FROM app.messages WHERE run_id=$1 AND role='assistant'",
    [run],
  );
  assert.equal(result.rowCount, 1);
  const expected = { A: '修正甲', B: '保留乙', C: '完成丙' };
  let previous = -1;
  for (const id of firstPublication) {
    const position = result.rows[0].content.indexOf(expected[id]);
    assert.ok(position > previous, `task ${id} should keep its original reply position`);
    assert.equal(result.rows[0].content.lastIndexOf(expected[id]), position);
    previous = position;
  }
  assert.deepEqual(
    (await state()).map((t) => t.status),
    ['succeeded', 'succeeded', 'succeeded'],
  );
  assert.equal((await state())[1].attempts, 1);
});

test('a failed first reply keeps its place when retried after a sibling succeeds', async () => {
  const now = new Date();
  const { run, digest } = await dispatch([task('A', []), task('B', [])], now);
  const a = await owner.claimTask(now, 5);
  const b = await successor.claimTask(now, 5);
  assert.equal(await successor.failTask(run, 'B', b.leaseToken, false, now), true);
  assert.equal(
    await owner.completeTask(run, 'A', a.leaseToken, { answer: '保留甲', sources: [] }, now),
    true,
  );
  await owner.retryQuestion(digest, run, randomUUID(), now, 'B');
  const retry = await successor.claimTask(now, 5);
  assert.equal(retry.task.taskId, 'B');
  assert.equal(
    await successor.completeTask(
      run,
      'B',
      retry.leaseToken,
      { answer: '修正乙', sources: [] },
      now,
    ),
    true,
  );
  const events = await sql.query(
    "SELECT task_id FROM app.run_events WHERE run_id=$1 AND type LIKE 'answer.preview%' AND task_id IS NOT NULL ORDER BY seq",
    [run],
  );
  assert.deepEqual(
    events.rows.map((e) => e.task_id),
    ['B', 'A', 'B'],
  );
  const messages = await sql.query(
    "SELECT content FROM app.messages WHERE run_id=$1 AND role='assistant'",
    [run],
  );
  assert.equal(messages.rowCount, 1);
  assert.match(messages.rows[0].content, /修正乙[\s\S]*保留甲/);
  assert.doesNotMatch(messages.rows[0].content, /失败|暂时无法回答/);
});

test('cancelling the parent invalidates both live task leases and queued dependents', async () => {
  const now = new Date();
  const { run, digest } = await dispatch([task('A', []), task('B', []), task('C', ['A'])], now);
  const a = await owner.claimTask(now, 5);
  const b = await successor.claimTask(now, 5);
  assert.equal((await owner.cancel(digest, run, now)).status, 'cancelled');
  assert.equal(
    await owner.completeTask(run, 'A', a.leaseToken, { answer: '取消后迟到', sources: [] }, now),
    false,
  );
  assert.equal(await successor.heartbeatTask(run, 'B', b.leaseToken, now, 5), false);
  assert.equal(await owner.claimTask(now, 5), null);
  const late = await sql.query(
    "SELECT count(*)::int AS count FROM app.run_events WHERE run_id=$1 AND (type LIKE 'answer.%' OR type='run.completed')",
    [run],
  );
  assert.equal(late.rows[0].count, 0);
});
test('limits manual read retries to three distinct operations without charging a duplicate or rerunning a successful sibling', async () => {
  const now = new Date();
  const { run, digest } = await dispatch([task('first', []), task('second', [])], now);
  const first = await owner.claimTask(now, 10);
  const second = await successor.claimTask(now, 10);
  assert.equal(
    await owner.completeTask(
      run,
      'first',
      first.leaseToken,
      { answer: '保留第一项', sources: [] },
      now,
    ),
    true,
  );
  assert.equal(await successor.failTask(run, 'second', second.leaseToken, false, now), true);
  for (let round = 0; round < 3; round++) {
    const requestId = randomUUID();
    await owner.retryQuestion(digest, run, requestId, now, 'second');
    const retry = await owner.claimTask(now, 10);
    assert.equal(retry.task.taskId, 'second');
    assert.equal(await successor.claimTask(now, 10), null);
    await owner.failTask(run, 'second', retry.leaseToken, false, now);
    // Simulate receiving the original response late, after this attempt has already failed.
    await successor.retryQuestion(digest, run, requestId, now, 'second');
    assert.equal(await owner.claimTask(now, 10), null);
  }
  const details = await owner.detail(digest, run, now);
  assert.deepEqual(details.retryableTasks, []);
  assert.equal(details.retryableQuestion, false);
  await assert.rejects(
    owner.retryQuestion(digest, run, randomUUID(), now, 'second'),
    (e) => e.code === 'QUESTION_NOT_RETRYABLE',
  );
  const { rows } = await sql.query(
    "SELECT count(*)::int AS count FROM app.run_events WHERE run_id=$1 AND type='task.started' AND task_id='first'",
    [run],
  );
  assert.equal(rows[0].count, 1);
});

test('cancel keeps the delivered B as the only history reply and rejects a late A', async () => {
  const now = new Date();
  const { run, digest } = await dispatch([task('A', []), task('B', [])], now);
  const a = await owner.claimTask(now, 5);
  const b = await successor.claimTask(now, 5);
  const source = {
    id: 'B',
    documentId: 'doc-b',
    title: '图录',
    url: null,
    version: '1',
    excerpt: '可在预展领取',
  };
  const answer = { answer: '图录可在预展领取', sources: [source] };
  assert.equal(await successor.completeTask(run, 'B', b.leaseToken, answer, now), true);
  const { data } = await owner.events(digest, run, 0, now);
  const previews = data.filter((e) => e.type === 'answer.preview');
  assert.deepEqual(
    previews.map((e) => e.taskId),
    ['B'],
  );
  assert.match(previews[0].message, /图录可在预展领取/);

  const cancelled = await owner.cancel(digest, run, now);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(await owner.cancel(digest, run, now), cancelled);
  assert.equal(
    await owner.completeTask(run, 'A', a.leaseToken, { answer: '迟到结果', sources: [] }, now),
    false,
  );
  const history = await sql.query(
    "SELECT content,sources FROM app.messages WHERE role='assistant' AND run_id=$1",
    [run],
  );
  assert.deepEqual(history.rows, [{ content: previews[0].message, sources: [source] }]);
  const afterCancel = await owner.events(digest, run, cancelled.lastEventSequence, now);
  assert.deepEqual(afterCancel.data, []);
});

test('refresh preserves the independent answer after a form resume is queued but before it is claimed', async () => {
  const now = new Date();
  const { run, digest } = await dispatch(
    [{ ...task('form', []), type: 'consultation' }, task('B', [])],
    now,
  );
  const forms = createFormRepository(db);
  const form = await owner.claimTask(now, 5);
  const b = await successor.claimTask(now, 5);
  const interruptId = randomUUID();
  const draft = await forms.runtime(run, form.leaseToken, () => now).ensure({});
  await forms.pause(
    run,
    form.leaseToken,
    { interruptId, draftId: draft.id, draftVersion: draft.version, prompt: '请补充预约信息。' },
    now,
  );
  await successor.completeTask(
    run,
    'B',
    b.leaseToken,
    { answer: '图录可在预展领取', sources: [] },
    now,
  );
  const snapshot = () => owner.snapshot(digest, draft.conversationId, now);
  const waiting = await snapshot();
  assert.equal(waiting.previews.length, 1);
  assert.match(waiting.previews[0].message, /图录可在预展领取/);
  await forms.resume(
    digest,
    run,
    {
      action: 'update',
      requestId: randomUUID(),
      interruptId,
      expectedVersion: draft.version,
      fields: { name: '演示访客' },
    },
    now,
  );
  const queued = await snapshot();
  assert.equal(queued.data[0].status, 'queued');
  assert.equal(queued.data[0].interruptId, interruptId);
  assert.deepEqual(queued.previews, waiting.previews);
  await owner.cancel(digest, run, now);
});
