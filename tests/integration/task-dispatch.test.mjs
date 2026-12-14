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
async function dispatch(planTasks, now, input = 'fixture') {
  const [visitor, conversation, message, run] = Array.from({ length: 4 }, () => randomUUID());
  await sql.query('INSERT INTO app.visitors(id,created_at) VALUES ($1,$2)', [visitor, now]);
  await sql.query(
    "INSERT INTO app.conversations(id, visitor_id, client_conversation_id,title,created_at,updated_at,message_count,next_sequence) VALUES ($1,$2,$3,'fixture',$4,$4,1,2)",
    [conversation, visitor, randomUUID(), now],
  );
  await sql.query(
    "INSERT INTO app.messages(id,conversation_id,role,content,sequence,created_at) VALUES ($1,$2,'user',$3,1,$4)",
    [message, conversation, input, now],
  );
  await sql.query(
    'INSERT INTO app.workflow_runs(id,conversation_id,user_message_id,input,created_at,updated_at,response_deadline_at) VALUES ($1,$2,$3,$4,$5,$5,$6)',
    [run, conversation, message, input, now, new Date(+now + 30_000)],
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

test('v2 dependency identity, fenced concurrent reservations and private projection survive dispatch', async () => {
  const now = new Date();
  const binding = { fromTask: 'A', select: 'sessionScopes', as: 'scope' };
  const a = { ...task('A', []), schemaVersion: 2, type: 'auction' };
  const b = { ...task('B', ['A']), schemaVersion: 2, bindings: [binding] };
  const { run } = await dispatch([a, b], now);
  const claim = await owner.claimTask(now, 10);
  const token = claim.leaseToken;
  assert.equal(await owner.reserveCall(run, 'A', randomUUID(), 'model', now), false);
  assert.equal(await owner.reserveCall(run, 'A', token, 'tool', new Date(+now + 11000)), false);
  const attempts = await Promise.all(
    Array.from({ length: 22 }, (_, i) =>
      (i % 2 ? owner : successor).reserveCall(run, 'A', token, 'model', now),
    ),
  );
  assert.equal(attempts.filter(Boolean).length, 16);
  const session = {
    eventId: 'demo-event',
    sessionId: 'demo-session',
    title: '甲',
    sourceUrl: null,
  };
  const result = {
    answer: '专场甲',
    sources: [],
    schemaVersion: 2,
    taskId: 'A',
    outcome: 'answered',
    data: { kind: 'session_list', mode: 'list', sessions: [session], total: 1 },
  };
  await assert.rejects(owner.completeTask(run, 'A', token, { answer: '无范围', sources: [] }, now));
  await assert.rejects(owner.completeTask(run, 'A', token, { ...result, taskId: 'B' }, now));
  assert.equal(await owner.completeTask(run, 'A', token, result, now), true);
  const next = await successor.claimTask(now, 5);
  assert.deepEqual(next.task.bindings, [binding]);
  assert.deepEqual(next.dependencies, [{ ...result, question: a.question }]);
  assert.equal(await owner.reserveCall(run, 'A', token, 'tool', now), false);
  assert.equal(await successor.reserveCall(run, 'B', next.leaseToken, 'model', now), false);
  assert.equal(await successor.reserveCall(run, 'B', next.leaseToken, 'tool', now), true);
  const answer = {
    answer: '该场暂无有效资料',
    sources: [],
    schemaVersion: 2,
    taskId: 'B',
    outcome: 'insufficient_evidence',
    data: { kind: 'policy', coverage: [{ scope: session, sourceIds: [] }] },
  };
  // A syntactically valid policy response must still refer to exactly the
  // selection supplied by the bound task, before it can unlock a form.
  for (const coverage of [
    [],
    [{ scope: { ...session, sessionId: 'demo-elsewhere' }, sourceIds: [] }],
    [{ scope: { ...session, eventId: 'demo-other-event' }, sourceIds: [] }],
  ]) {
    await assert.rejects(
      successor.completeTask(
        run,
        'B',
        next.leaseToken,
        { ...answer, data: { kind: 'policy', coverage } },
        now,
      ),
      /scope/i,
    );
  }
  assert.equal(await successor.completeTask(run, 'B', next.leaseToken, answer, now), true);
  const events = await sql.query('SELECT message FROM app.run_events WHERE run_id=$1', [run]);
  assert.doesNotMatch(JSON.stringify(events.rows), /session_list|demo-session|schemaVersion/);
});

for (const outcome of ['insufficient_evidence', 'answered', 'partial', 'no_match']) {
  test(`a policy outage blocks consultation until a fenced retry returns ${outcome}`, async () => {
    const now = new Date();
    const scope = { eventId: 'demo-event', sessionId: 'demo-ink', title: '墨韵', sourceUrl: null };
    const a = {
      ...task('A', []),
      schemaVersion: 2,
      type: 'auction',
      visibility: 'internal',
      arguments: { ...task('A', []).arguments, intent: 'session_detail', q: scope.title },
    };
    const b = {
      ...task('B', ['A']),
      schemaVersion: 2,
      question: '该专场的保证金是多少？',
      bindings: [{ fromTask: 'A', select: 'sessionScopes', as: 'scope' }],
    };
    const c = {
      ...task('C', ['A', 'B']),
      type: 'consultation',
      schemaVersion: 2,
      runWhen: { task: 'B', outcomes: ['insufficient_evidence'] },
    };
    const { run, digest } = await dispatch(
      [a, b, c],
      now,
      '墨韵专场的保证金是多少？如果资料没写清，帮我预约客服咨询。',
    );
    const status = async () =>
      (
        await sql.query(
          'SELECT status,attempts FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
          [run],
        )
      ).rows;
    const catalogue = await owner.claimTask(now, 5);
    const sessions = outcome === 'no_match' ? [] : [scope];
    const located = {
      schemaVersion: 2,
      taskId: 'A',
      answer: '内部定位结果',
      outcome: sessions.length ? 'answered' : 'no_match',
      data: {
        kind: 'session_list',
        mode: sessions.length ? 'detail' : 'list',
        sessions,
        total: sessions.length,
      },
      sources: [],
    };
    assert.equal(await owner.completeTask(run, 'A', catalogue.leaseToken, located, now), true);
    const first = await owner.claimTask(now, 5);
    assert.equal(await owner.failTask(run, 'B', first.leaseToken, false, now), true);
    assert.deepEqual(await status(), [
      { status: 'succeeded', attempts: 1 },
      { status: 'failed', attempts: 1 },
      { status: 'blocked', attempts: 0 },
    ]);
    assert.equal(await successor.claimTask(now, 5), null);
    const retryId = randomUUID();
    await owner.retryQuestion(digest, run, retryId, now, 'B');
    const retried = await successor.claimTask(now, 5);
    assert.equal(retried.task.taskId, 'B');
    await owner.retryQuestion(digest, run, retryId, now, 'B');
    const sources = (outcome === 'partial' ? [100, 200] : outcome === 'answered' ? [100] : []).map(
      (amount) => ({
        id: 'chunk-' + amount,
        documentId: 'doc-' + amount,
        title: '演示条款',
        url: null,
        version: '1',
        excerpt: `保证金为${amount}元。`,
      }),
    );
    const policy = {
      schemaVersion: 2,
      taskId: 'B',
      answer: '规则复核完成',
      outcome,
      sources,
      data: {
        kind: 'policy',
        coverage: sessions.map((s) => ({
          scope: s,
          sourceIds: sources.map((source) => source.id),
        })),
        ...(outcome === 'partial' && { conflict: true }),
        ...(outcome === 'no_match' && { selection: 'no_match' }),
      },
    };
    assert.equal(await owner.completeTask(run, 'B', first.leaseToken, policy, now), false);
    assert.equal(await owner.claimTask(now, 5), null);
    assert.equal(await successor.completeTask(run, 'B', retried.leaseToken, policy, now), true);
    const claims = (
      await Promise.all([owner.claimTask(now, 5), successor.claimTask(now, 5)])
    ).filter(Boolean);
    if (outcome === 'insufficient_evidence') {
      assert.deepEqual(
        claims.map((item) => item.task.taskId),
        ['C'],
      );
      assert.equal((await owner.cancel(digest, run, now)).status, 'cancelled');
      const form = createFormRepository(db).runtime(run, claims[0].leaseToken, () => now);
      await assert.rejects(form.ensure({}), { code: 'RUN_LEASE_LOST' });
      assert.deepEqual((await status())[2], { status: 'cancelled', attempts: 1 });
    } else {
      assert.deepEqual(claims, []);
      assert.deepEqual((await status())[2], { status: 'skipped', attempts: 0 });
      assert.equal((await owner.detail(digest, run, now)).status, 'completed');
    }
    assert.equal(
      (await sql.query('SELECT id FROM app.form_drafts WHERE run_id=$1', [run])).rowCount,
      0,
    );
    const messages = await sql.query(
      "SELECT content FROM app.messages WHERE run_id=$1 AND role='assistant'",
      [run],
    );
    assert.equal(messages.rowCount, 1);
    assert.match(messages.rows[0].content, /规则复核完成/);
    const { data } = await owner.events(digest, run, 0, now);
    assert.doesNotMatch(
      JSON.stringify([data, messages.rows]),
      /内部定位结果|问题A|问题C|condition_not_met/,
    );
    assert.deepEqual(
      [
        ...new Set(
          data.filter((e) => e.type.startsWith('answer.preview') && e.taskId).map((e) => e.taskId),
        ),
      ],
      ['B'],
    );
  });
}

test('scope request atomically inserts or reuses a private task only once and cannot exceed the cap', async () => {
  const now = new Date();
  for (const fill of [0, 1, 4]) {
    const request = {
      ...task('policy', []),
      schemaVersion: 2,
      scopeLookup: { q: '古代书画', eventQuery: null },
    };
    const lookup = {
      ...task('lookup', []),
      type: 'auction',
      schemaVersion: 2,
      arguments: { ...task('x', []).arguments, intent: 'session_detail', q: request.scopeLookup.q },
    };
    const { run, digest } = await dispatch(
      [
        request,
        ...(fill === 1
          ? [lookup]
          : Array.from({ length: fill }, (_, i) => ({ ...task('t' + i, []), schemaVersion: 2 }))),
      ],
      now,
    );
    const claimed = await owner.claimTask(now, 10);
    assert.equal(claimed.task.taskId, 'policy');
    const seen = await Promise.all(
      [owner, successor].map((host) => host.requestScope(run, 'policy', claimed.leaseToken, now)),
    );
    assert.equal(seen.filter(Boolean).length, 1);
    const tasks = (
      await sql.query(
        'SELECT plan,status FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
        [run],
      )
    ).rows;
    assert.equal(tasks.length, fill === 4 ? 5 : 2);
    assert.equal(tasks[0].plan.scopeLookup, undefined);
    assert.equal(tasks[0].status, 'queued');
    if (fill === 4) assert.equal(tasks[0].plan.type, 'clarify');
    else {
      assert.equal(tasks[1].plan.type, 'auction');
      assert.deepEqual(tasks[0].plan.dependsOn, [tasks[1].plan.taskId]);
      assert.equal(tasks[0].plan.bindings[0].fromTask, tasks[1].plan.taskId);
      if (!fill) assert.equal(tasks[1].plan.visibility, 'internal');
    }
    await owner.cancel(digest, run, now);
  }
});

async function seedChoiceSessions(eventId) {
  const sessions = ['one', 'two'].map((s, i) => ({
    sessionId: eventId + '-' + s,
    eventId,
    title: '专场' + i,
    sourceUrl: null,
  }));
  await sql.query(
    "INSERT INTO app.auction_events (id,title,city,venue,address,starts_at,ends_at,description,source_note) VALUES ($1,'test','test','test','test',now(),now()+interval '1 day','test','test')",
    [eventId],
  );
  for (const s of sessions)
    await sql.query(
      "INSERT INTO app.auctions(id,event_id,title,category,starts_at,ends_at,description,source_note) VALUES ($1,$2,$3,'painting',now(),now()+interval '1 hour','test','test')",
      [s.sessionId, eventId, s.title],
    );
  return sessions;
}

test('an opaque persisted choice is bound to the visitor and version, resumes only its branch and revises a single answer', async () => {
  const now = new Date();
  const a = {
    ...task('a', []),
    schemaVersion: 2,
    type: 'auction',
    visibility: 'internal',
    arguments: { ...task('x', []).arguments, intent: 'session_detail' },
  };
  const b = {
    ...task('b', ['a']),
    schemaVersion: 2,
    bindings: [{ fromTask: 'a', select: 'sessionScopes', as: 'scope' }],
  };
  const c = { ...task('c', []), schemaVersion: 2 };
  const { run, digest } = await dispatch([a, b, c], now);
  const { conversationId } = await owner.detail(digest, run, now);
  const sessions = await seedChoiceSessions('demo-choice');
  const result = async (claimed, data, outcome, text) =>
    assert.ok(
      await owner.completeTask(
        run,
        claimed.task.taskId,
        claimed.leaseToken,
        { answer: text, sources: [], schemaVersion: 2, taskId: claimed.task.taskId, outcome, data },
        now,
      ),
    );
  const original = await owner.claimTask(now, 10);
  const sibling = await owner.claimTask(now, 10);
  await result(sibling, { kind: 'policy', coverage: [] }, 'insufficient_evidence', '独立答案');
  await result(
    original,
    { kind: 'session_list', mode: 'list', ambiguous: true, sessions, total: 2 },
    'need_clarification',
    '内部',
  );
  await result(
    await owner.claimTask(now, 10),
    { kind: 'policy', selection: 'ambiguous', coverage: [] },
    'need_clarification',
    '需要选择',
  );
  const [choice] = await successor.clarifications(digest, conversationId, now);
  assert.equal(choice.question, b.question);
  assert.equal(choice.choices.length, 2);
  const request = {
    runId: run,
    taskId: 'a',
    choiceId: choice.choices[1].id,
    version: choice.version,
  };
  for (const patch of [{ version: 999 }, { taskId: 'c' }, { choiceId: randomUUID() }])
    await assert.rejects(owner.choose(digest, conversationId, { ...request, ...patch }, now), {
      code: 'CLARIFICATION_EXPIRED',
    });
  await assert.rejects(successor.choose(randomUUID(), conversationId, request, now), {
    code: 'SESSION_REQUIRED',
  });
  await assert.rejects(owner.choose(digest, randomUUID(), request, now), { code: 'RUN_NOT_FOUND' });
  await sql.query('UPDATE app.visitor_sessions SET expires_at=$2 WHERE token_digest=$1', [
    digest,
    new Date(+now + 3600000),
  ]);
  await assert.rejects(owner.choose(digest, conversationId, request, new Date(+now + 1800001)), {
    code: 'CLARIFICATION_EXPIRED',
  });
  const raced = await Promise.allSettled(
    [owner, successor].map((host) => host.choose(digest, conversationId, request, now)),
  );
  assert.equal(raced.filter((r) => r.status === 'fulfilled').length, 1);
  const selected = await successor.claimTask(now, 5);
  assert.equal(selected.task.selectedSession, sessions[1].sessionId);
  assert.equal(await owner.claimTask(now, 5), null);
  await result(
    selected,
    { kind: 'session_list', mode: 'detail', total: 1, sessions: [sessions[1]] },
    'answered',
    '已定位',
  );
  const rule = await successor.claimTask(now, 5);
  assert.equal(rule.task.taskId, 'b');
  await result(
    rule,
    { kind: 'policy', coverage: [{ scope: sessions[1], sourceIds: [] }] },
    'insufficient_evidence',
    '已核实第二场',
  );
  const messages = await sql.query(
    "SELECT content FROM app.messages WHERE run_id=$1 AND role='assistant'",
    [run],
  );
  assert.equal(messages.rowCount, 1);
  assert.match(messages.rows[0].content, /独立答案[\s\S]*已核实第二场/);
  assert.doesNotMatch(messages.rows[0].content, /需要选择|内部/);
  assert.deepEqual(await owner.clarifications(digest, conversationId, now), []);
  await assert.rejects(owner.choose(digest, conversationId, request, now), {
    code: 'CLARIFICATION_EXPIRED',
  });
});
test('choosing while an appointment waits fences a running dependent with the old scope', async () => {
  const now = new Date();
  const a = {
    ...task('a', []),
    schemaVersion: 2,
    type: 'auction',
    arguments: { ...task('x', []).arguments, intent: 'session_detail' },
  };
  const b = {
    ...task('b', ['a']),
    schemaVersion: 2,
    bindings: [{ fromTask: 'a', select: 'sessionScopes', as: 'scope' }],
  };
  const form = { ...task('form', []), schemaVersion: 2, type: 'consultation' };
  const { run, digest } = await dispatch([a, b, form], now, '我想预约咨询');
  const { conversationId } = await owner.detail(digest, run, now);
  const sessions = await seedChoiceSessions('demo-appointment');
  const first = await owner.claimTask(now, 5);
  await owner.completeTask(
    run,
    'a',
    first.leaseToken,
    {
      taskId: 'a',
      schemaVersion: 2,
      outcome: 'need_clarification',
      answer: '选择专场',
      sources: [],
      data: { kind: 'session_list', mode: 'list', ambiguous: true, sessions, total: 2 },
    },
    now,
  );
  const old = await owner.claimTask(now, 5);
  assert.equal(old.task.taskId, 'b');
  await sql.query(
    "UPDATE app.workflow_tasks SET status='waiting_input',response_deadline_at=null WHERE run_id=$1 AND task_id='form'",
    [run],
  );
  await sql.query(
    "UPDATE app.workflow_runs SET status='waiting_input',interrupt_id='paused',response_deadline_at=null WHERE id=$1",
    [run],
  );
  const [pending] = await owner.clarifications(digest, conversationId, now);
  await owner.choose(
    digest,
    conversationId,
    { runId: run, taskId: 'a', version: pending.version, choiceId: pending.choices[0].id },
    now,
  );
  assert.equal(
    await successor.completeTask(
      run,
      'b',
      old.leaseToken,
      { answer: '失效结果', sources: [] },
      now,
    ),
    false,
  );
  assert.equal((await owner.detail(digest, run, now)).status, 'waiting_input');
  assert.equal((await owner.detail(digest, run, now)).interruptId, 'paused');
  assert.equal((await successor.claimTask(now, 5)).task.taskId, 'a');
  await owner.cancel(digest, run, now);
});

test('withdrawal between previews suppresses the old source in new deliveries without losing the sibling', async () => {
  const previous = process.env.KNOWLEDGE_RELEASES;
  process.env.KNOWLEDGE_RELEASES = 'database';
  try {
    const now = new Date();
    const source = { documentId: 'synthetic', title: '测试', version: 'v1', url: null };
    const ref = {
      ...source,
      datasetId: 'synthetic',
      approved: true,
      effectiveAt: new Date(+now - 60_000).toISOString(),
      expiresAt: new Date(+now + 60_000).toISOString(),
    };
    await sql.query(
      "INSERT INTO app.release_heads(source_key,current_id,revision) VALUES ('test','v1',1)",
    );
    await sql.query(
      "INSERT INTO app.release_versions(id,source_key,kind,ref,metadata,revision,status,effective_at,expires_at,approved_at,published_at) VALUES ('v1','test','document',$1::jsonb,'{}',0,'published',now()-interval '1 minute',now()+interval '1 minute',now(),now())",
      [JSON.stringify(ref)],
    );
    const { run, digest } = await dispatch([task('A', []), task('B', [])], now);
    const first = await owner.claimTask(now, 10);
    const second = await successor.claimTask(now, 10);
    const initial = {
      answer: '旧条款金额111元',
      sources: [{ ...source, id: 'p', excerpt: '111元' }],
    };
    await owner.completeTask(run, 'A', first.leaseToken, initial, now);
    const before = (await owner.events(digest, run, 0, now)).data;
    assert.match(before.at(-1).message, /111元/);
    await sql.query(
      "UPDATE app.release_heads SET current_id=NULL,revision=2 WHERE source_key='test'",
    );
    await successor.completeTask(
      run,
      'B',
      second.leaseToken,
      { answer: '独立目录答案', sources: [] },
      now,
    );
    const after = (await owner.events(digest, run, before.at(-1).seq, now)).data;
    assert.doesNotMatch(JSON.stringify(after), /111元/);
    const saved = (
      await sql.query(
        "SELECT content,sources FROM app.messages WHERE run_id=$1 AND role='assistant'",
        [run],
      )
    ).rows[0];
    assert.match(saved.content, /资料已更新[\s\S]*独立目录答案/);
    assert.deepEqual(saved.sources, []);
  } finally {
    if (previous === undefined) delete process.env.KNOWLEDGE_RELEASES;
    else process.env.KNOWLEDGE_RELEASES = previous;
  }
});
