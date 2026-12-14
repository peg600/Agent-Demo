import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { holdLegacyWindow } from '../../apps/api/dist/repositories/workflow-handoff.js';
import { once } from 'node:events';
import {
  NeedsDependency,
  synthesize,
  buildSynthesis,
} from '../../apps/api/dist/agent/synthesis.js';
import { previousSelection } from '../../apps/api/dist/repositories/query-choices.js';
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
// Opt-in: sends only the four fixed, synthetic questions below to the configured model.
// Report plan labels, latency and predicate coverage without printing model content.
if (process.env.GARD_LIVE_DISPATCH_PLANNING === '1')
  test('P2-03 compares short and full planners on the same input and checks compound intent coverage', async () => {
    const { createStructuredModel } = await import('../../apps/api/dist/adapters/deepseek.js');
    const { planFormTasks } = await import('../../apps/api/dist/agent/planner.js');
    const { supervisorModel } = await import('../../apps/api/dist/agent/online-runtime.js');
    const pair =
      '请列出中国嘉德2026年秋季拍卖会北京的书画专场。另外，一般委托他人代领拍品要准备什么材料？';
    const cases = [
      [
        'detail',
        '请查一下齐白石的《有余图》详情',
        [
          (p) =>
            p.type === 'auction' &&
            p.arguments.lot?.title === '有余图' &&
            p.arguments.lot.artistName === '齐白石',
        ],
      ],
      [
        'independent',
        pair,
        [
          (p) =>
            p.type === 'auction' &&
            p.arguments.city === '北京' &&
            p.arguments.category === 'painting' &&
            p.arguments.eventQuery?.includes('2026'),
          (p) => p.type === 'knowledge' && !p.dependsOn.length && /提货|代领/.test(p.question),
        ],
      ],
      [
        'recommend',
        '推荐齐白石作品，查对应保证金，另外一般能否委托提货？',
        [
          (p) => p.type === 'auction' && p.arguments.lot?.artistName === '齐白石',
          (p) => p.type === 'knowledge' && p.bindings?.length && p.question.includes('保证金'),
          (p) => p.type === 'knowledge' && !p.dependsOn.length && /代领|提货/.test(p.question),
        ],
      ],
      [
        'remote',
        '我不能到现场，推荐适合远程参与的拍品并说明流程。',
        [
          (p) => p.type === 'auction' && p.visibility === 'internal',
          (p) => p.type === 'synthesis',
          (p) => p.type === 'knowledge' && !p.dependsOn.length && p.visibility !== 'internal',
        ],
      ],
    ];
    for (const [name, input, expected] of cases) {
      for (const order of name === 'detail' || name === 'independent'
        ? ['generated', 'dependency']
        : ['generated']) {
        const runId = randomUUID();
        const signal = AbortSignal.timeout(24000);
        let calls = 0;
        const model = supervisorModel(createStructuredModel(), {
          signal,
          runtime: {
            owner: { kind: 'planning', runId },
            reserve: async () => {
              calls++;
              return true;
            },
          },
        });
        const start = performance.now();
        const tasks = await planFormTasks(
          model,
          { runId, conversationId: randomUUID(), input, history: [] },
          signal,
          5,
          order,
        );
        console.log({
          name,
          order,
          calls,
          ms: Math.round(performance.now() - start),
          hits: expected.map((e) => tasks.some(e)),
          tasks: tasks.map(
            (p) => p.type + '-' + (p.visibility ?? 'user') + '-' + p.dependsOn.length,
          ),
        });
        assert.ok(
          expected.every((e) => tasks.some(e)),
          name + ' lost an intent or restriction',
        );
        if (name === 'detail' || name === 'independent')
          assert.equal(calls, 1, name + ' added a model round trip');
      }
    }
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
async function dispatch(planTasks, now, input = 'fixture', repo = owner, checkFence = false) {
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
  const plan = await repo.claim(now, 5);
  assert.equal(plan.runId, run);
  if (checkFence)
    assert.equal(
      await successor.dispatchTasks(
        run,
        plan.leaseToken,
        [{ ...task('new', []), schemaVersion: 2 }],
        now,
      ),
      false,
    );
  assert.equal(await repo.dispatchTasks(run, plan.leaseToken, planTasks, now), true);
  return { run, digest };
}
// Optional rehearsal compiles the two pre-v2 queue modules from a pinned
// repository commit. They run against the isolated database and share only
// the current connection pool, dependencies and low-level helper imports.
async function withBeforeV2(work) {
  if (process.env.GARD_LEGACY_REHEARSAL !== '1') return work(owner);
  const base = 'c4c3ac88b4b32a3820f5cd9b978dee2297f52405';
  const ts = await import('typescript');
  const dir = await mkdtemp(
    fileURLToPath(new URL('../../apps/api/dist/repositories/replay-', import.meta.url)),
  );
  const paths = [];
  try {
    for (const entry of ['workflow-task-repository', 'workflow-repository']) {
      const source = execFileSync(
        'git',
        ['show', base + ':apps/api/src/repositories/' + entry + '.ts'],
        { encoding: 'utf8', windowsHide: true },
      );
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      const path = join(dir, entry + '.js');
      const rewritten = outputText.replace(/from '(\.\.?\/[^']+)'/g, (line, ref) =>
        ref === './workflow-task-repository.js' ? line : "from '../" + ref + "'",
      );
      await writeFile(path, rewritten, { flag: 'wx' });
      paths.push(path);
    }
    const legacy = await import(pathToFileURL(paths[1]).href);
    const old = legacy.createWorkflowRepository(createLazyPool(() => url));
    try {
      await work(old);
    } finally {
      await old.close();
    }
  } finally {
    for (const path of paths) await unlink(path);
    await rmdir(dir);
  }
}

test('P1-04 and P9-04 handoff drains v2, fences incompatible writes and recovers a failed legacy branch', async () => {
  const now = new Date();
  const later = new Date(+now + 1100);
  const first = await dispatch([{ ...task('V', []), schemaVersion: 2 }], now);
  const a = await owner.claimTask(now, 1);
  const guard = await sql.connect();
  try {
    await assert.rejects(
      holdLegacyWindow(guard, async () => assert.fail('legacy worker cannot start')),
      /compatible worker/,
    );
    const reclaimed = await successor.claimTask(later, 5);
    assert.equal(reclaimed.task.taskId, 'V');
    assert.equal(await owner.failTask(first.run, 'V', a.leaseToken, false, later), false);
    assert.ok(
      await successor.completeTask(
        first.run,
        'V',
        reclaimed.leaseToken,
        {
          schemaVersion: 2,
          taskId: 'V',
          outcome: 'insufficient_evidence',
          data: { kind: 'policy', coverage: [] },
          answer: '保留的新版答复',
          sources: [],
        },
        later,
      ),
    );
    let original;
    await holdLegacyWindow(guard, async () => {
      await withBeforeV2(async (old) => {
        original = await dispatch(
          [task('A', []), task('B', []), task('C', ['A'])],
          later,
          'fixture',
          old,
          true,
        );
        const left = await old.claimTask(later, 5);
        const right = await old.claimTask(later, 5);
        assert.equal(left.runId, original.run);
        assert.equal(right.runId, original.run);
        assert.equal(left.task.schemaVersion, undefined);
        assert.ok(
          await old.completeTask(
            original.run,
            'B',
            right.leaseToken,
            { answer: '保留旧版乙', sources: [] },
            later,
          ),
        );
        assert.ok(await old.failTask(original.run, 'A', left.leaseToken, false, later));
        assert.equal((await old.detail(original.digest, original.run, later)).status, 'failed');
      });
    });
    await successor.retryQuestion(original.digest, original.run, randomUUID(), later, 'A');
    for (const id of ['A', 'C']) {
      const branch = await owner.claimTask(later, 5);
      assert.equal(branch.task.taskId, id);
      assert.equal(branch.task.schemaVersion, undefined);
      assert.ok(
        await owner.completeTask(
          original.run,
          id,
          branch.leaseToken,
          { answer: '重试' + id, sources: [] },
          later,
        ),
      );
    }
    const all = await sql.query(
      "SELECT run_id,content FROM app.messages WHERE run_id=ANY($1::uuid[]) AND role='assistant'",
      [[first.run, original.run]],
    );
    assert.equal(all.rowCount, 2);
    assert.match(
      all.rows.find((r) => r.run_id === original.run).content,
      /保留旧版乙[\s\S]*重试A[\s\S]*重试C/,
    );
    assert.match(all.rows.find((r) => r.run_id === first.run).content, /保留的新版答复/);
  } finally {
    guard.release(true);
  }
});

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
test('P8-03 caps read leases at eight across explicitly retried branches and competing workers', async () => {
  const now = new Date();
  const { run, digest } = await dispatch(
    [task('A', []), task('B', []), task('C', []), task('D', []), task('E', [])],
    now,
  );
  for (const expected of ['A', 'B', 'C', 'D', 'E']) {
    const claim = await owner.claimTask(now, 10);
    assert.equal(claim.task.taskId, expected);
    assert.ok(await owner.failTask(run, expected, claim.leaseToken, false, now));
  }
  await owner.retryQuestion(digest, run, randomUUID(), now);
  const counts = async () =>
    Number(
      (await sql.query('SELECT task_tool_calls FROM app.workflow_runs WHERE id=$1', [run])).rows[0]
        .task_tool_calls,
    );
  assert.equal(await counts(), 5);
  for (const expected of ['A', 'B']) {
    const claim = await successor.claimTask(now, 10);
    assert.equal(claim.task.taskId, expected);
    assert.ok(await successor.failTask(run, expected, claim.leaseToken, false, now));
  }
  const claims = await Promise.all([owner.claimTask(now, 10), successor.claimTask(now, 10)]);
  const last = claims.find(Boolean);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(last.task.taskId, 'C');
  assert.ok(await owner.failTask(run, 'C', last.leaseToken, false, now));
  assert.equal(await owner.claimTask(now, 10), null);
  assert.equal(await counts(), 8);
  const detail = await successor.detail(digest, run, now);
  assert.deepEqual(detail.retryableTasks, []);
  assert.equal(detail.retryableQuestion, false);
  await assert.rejects(
    owner.retryQuestion(digest, run, randomUUID(), now, 'A'),
    (e) => e.code === 'QUESTION_NOT_RETRYABLE',
  );
  assert.equal(await owner.claimTask(now, 10), null);
  assert.equal(await counts(), 8);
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
  assert.equal(
    await owner.claimTask(now, 10),
    null,
    'do not dispatch while the scope is ambiguous',
  );
  assert.equal((await owner.detail(digest, run, now)).status, 'waiting_input');
  assert.deepEqual(
    (
      await sql.query(
        'SELECT task_id,status,attempts,response_deadline_at FROM app.workflow_tasks WHERE run_id=$1 ORDER BY task_id',
        [run],
      )
    ).rows,
    [
      { task_id: 'a', status: 'waiting_input', attempts: 1, response_deadline_at: null },
      { task_id: 'b', status: 'queued', attempts: 0, response_deadline_at: null },
      { task_id: 'c', status: 'succeeded', attempts: 1, response_deadline_at: null },
    ],
  );
  const paused = await owner.snapshot(digest, conversationId, now);
  assert.match(paused.previews[0].message, /独立答案[\s\S]*选择/);
  assert.doesNotMatch(paused.previews[0].message, /内部/);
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
  // Emulate a v2 worker that started its dependent before this upgrade.
  // Current workers leave this branch paused until a choice is validated.
  const old = { leaseToken: randomUUID() };
  await sql.query(
    "UPDATE app.workflow_tasks SET status='succeeded' WHERE run_id=$1 AND task_id='a'",
    [run],
  );
  await sql.query(
    "UPDATE app.workflow_tasks SET status='running',lease_token=$2,lease_until=$3 WHERE run_id=$1 AND task_id='b'",
    [run, old.leaseToken, new Date(+now + 5000)],
  );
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
    for (const mode of ['cancel', 'retry']) {
      await sql.query(
        "UPDATE app.release_heads SET current_id='v1',revision=revision+1 WHERE source_key='test'",
      );
      const next = await dispatch([task('A', []), task('B', [])], now);
      const a = await owner.claimTask(now, 10);
      const b = await successor.claimTask(now, 10);
      assert.ok(await owner.completeTask(next.run, 'A', a.leaseToken, initial, now));
      if (mode === 'retry')
        assert.ok(await successor.failTask(next.run, 'B', b.leaseToken, false, now));
      const delivered = (await owner.events(next.digest, next.run, 0, now)).data;
      assert.match(JSON.stringify(delivered), /111元/);
      await sql.query(
        "UPDATE app.release_heads SET current_id=NULL,revision=revision+1 WHERE source_key='test'",
      );
      if (mode === 'cancel') await owner.cancel(next.digest, next.run, now);
      else {
        await owner.retryQuestion(next.digest, next.run, randomUUID(), now, 'B');
        const retried = await successor.claimTask(now, 10);
        assert.equal(retried.task.taskId, 'B');
        await successor.completeTask(
          next.run,
          'B',
          retried.leaseToken,
          { answer: '重试成功', sources: [] },
          now,
        );
      }
      const fresh = await owner.events(next.digest, next.run, delivered.at(-1).seq, now);
      assert.doesNotMatch(JSON.stringify(fresh.data), /111元/);
      const final = await sql.query(
        "SELECT content,sources FROM app.messages WHERE run_id=$1 AND role='assistant'",
        [next.run],
      );
      assert.equal(final.rowCount, 1);
      assert.doesNotMatch(final.rows[0].content, /111元/);
      assert.deepEqual(final.rows[0].sources, []);
    }
  } finally {
    if (previous === undefined) delete process.env.KNOWLEDGE_RELEASES;
    else process.env.KNOWLEDGE_RELEASES = previous;
  }
});

test('P6-04 kills and recreates the API and worker before selecting a persisted query', async () => {
  const sessions = await seedChoiceSessions('demo-restart');
  const secret = randomUUID() + randomUUID();
  async function phase(previous) {
    const child = fork(new URL('../e2e/support/dispatch-restart.mjs', import.meta.url), [], {
      windowsHide: true,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GARD_E2E_DATABASE_URL: url,
        DATABASE_URL: url,
        CHECKPOINT_DATABASE_URL: url,
        SESSION_SECRET: secret,
        LANGFUSE_ENABLED: 'false',
        WEB_ORIGIN: 'http://127.0.0.1:5173',
      },
    });
    const exit = once(child, 'exit');
    const abort = AbortSignal.timeout(30000);
    try {
      const message = once(child, 'message', { signal: abort });
      child.send({ sessions, previous });
      const [state] = await Promise.race([
        message,
        exit.then(() => {
          throw Error('Restart subprocess exited prematurely');
        }),
      ]);
      return state;
    } finally {
      child.kill('SIGKILL');
      await exit;
    }
  }
  const first = await phase();
  const second = await phase(first);
  assert.equal(first.runId, second.runId);
  const events = await sql.query(
    "SELECT task_id FROM app.run_events WHERE run_id=$1 AND type='task.started' ORDER BY seq",
    [first.runId],
  );
  assert.deepEqual(events.rows.map((r) => r.task_id).sort(), ['A', 'A', 'B']);
  const history = await sql.query(
    "SELECT content FROM app.messages WHERE run_id=$1 AND role='assistant'",
    [first.runId],
  );
  assert.equal(history.rowCount, 1);
  assert.match(history.rows[0].content, /重启后核对第二场/);
  assert.match(history.rows[0].content, /保留的独立结果/);
});

test('P6-03 expiration skips a conditional consultation instead of treating it as missing evidence', async () => {
  const now = new Date();
  const a = {
    ...task('a', []),
    type: 'auction',
    schemaVersion: 2,
    visibility: 'internal',
    arguments: { ...task('a', []).arguments, intent: 'session_detail' },
  };
  const b = {
    ...task('b', ['a']),
    schemaVersion: 2,
    bindings: [{ fromTask: 'a', select: 'sessionScopes', as: 'scope' }],
  };
  const c = {
    ...task('c', ['b']),
    schemaVersion: 2,
    type: 'consultation',
    runWhen: { task: 'b', outcomes: ['insufficient_evidence'] },
  };
  const { run } = await dispatch([a, b, c], now, '如果查不到就帮我预约咨询');
  const sessions = await seedChoiceSessions('demo-expire');
  const claimed = await owner.claimTask(now, 5);
  await owner.completeTask(
    run,
    'a',
    claimed.leaseToken,
    {
      schemaVersion: 2,
      taskId: 'a',
      answer: '待选',
      outcome: 'need_clarification',
      sources: [],
      data: { kind: 'session_list', mode: 'list', ambiguous: true, total: 2, sessions },
    },
    now,
  );
  await successor.expireResponses(new Date(+now + 31000));
  assert.equal(
    (await sql.query('SELECT status FROM app.workflow_runs WHERE id=$1', [run])).rows[0].status,
    'waiting_input',
  );
  await successor.expireResponses(new Date(+now + 1800001));
  assert.equal(
    (await sql.query('SELECT status FROM app.workflow_runs WHERE id=$1', [run])).rows[0].status,
    'completed',
  );
  assert.deepEqual(
    (await sql.query('SELECT status FROM app.workflow_tasks WHERE run_id=$1', [run])).rows.map(
      (t) => t.status,
    ),
    ['skipped', 'skipped', 'skipped'],
  );
  assert.match(
    (
      await sql.query("SELECT content FROM app.messages WHERE run_id=$1 AND role='assistant'", [
        run,
      ])
    ).rows[0].content,
    /选项已过期/,
  );
  assert.equal(
    (await sql.query('SELECT id FROM app.form_drafts WHERE run_id=$1', [run])).rowCount,
    0,
  );
});

test('P2-04 reads only the preceding, published, live selection in the same conversation', async () => {
  const now = new Date();
  const sessions = await seedChoiceSessions('demo-pointer');
  const a = {
    ...task('a', []),
    type: 'auction',
    schemaVersion: 2,
    arguments: {
      ...task('a', []).arguments,
      intent: 'sessions',
      city: '北京',
      category: 'painting',
    },
  };
  const { run, digest } = await dispatch([a], now);
  const { conversationId: id } = await owner.detail(digest, run, now);
  const claim = await owner.claimTask(now, 5);
  await owner.completeTask(
    run,
    'a',
    claim.leaseToken,
    {
      schemaVersion: 2,
      taskId: 'a',
      answer: '专场0，专场1',
      outcome: 'answered',
      sources: [],
      data: { kind: 'session_list', mode: 'list', total: 2, sessions },
    },
    now,
  );
  let sequence = 3;
  async function follow(input, when = now) {
    const message = randomUUID();
    const id2 = randomUUID();
    await sql.query(
      "INSERT INTO app.messages (id,conversation_id,role,content,sequence,created_at) VALUES($1,$2,'user',$3,$4,$5)",
      [message, id, input, sequence++, when],
    );
    await sql.query(
      'INSERT INTO app.workflow_runs (id,conversation_id,user_message_id,input,created_at,updated_at,response_deadline_at) VALUES($1,$2,$3,$4,$5,$5,$6)',
      [id2, id, message, input, when, new Date(+when + 15000)],
    );
    const row = await successor.claim(when, 5);
    assert.equal(row.runId, id2);
    await sql.query(
      "UPDATE app.workflow_runs SET status='cancelled',lease_token=NULL,lease_until=NULL WHERE id=$1",
      [id2],
    );
    return row.reference;
  }
  assert.equal((await follow('第二场的保证金是多少？')).sessionId, sessions[1].sessionId);
  assert.equal(await follow('这场规则呢？'), undefined);
  assert.deepEqual((await follow('下一页')).args, { ...a.arguments, page: 2 });
  const other = await dispatch([task('z', [])], now);
  const { conversationId: elsewhere } = await owner.detail(other.digest, other.run, now);
  assert.equal(
    await previousSelection(sql, elsewhere, other.run, '第二场的保证金是多少？', now),
    undefined,
  );
  assert.equal(
    await previousSelection(sql, elsewhere, run, '第二场的保证金是多少？', now),
    undefined,
  );
  await owner.cancel(other.digest, other.run, now);
  await sql.query("UPDATE app.auctions SET title='已变更' WHERE id=$1", [sessions[1].sessionId]);
  assert.equal(await follow('第二场的详情'), undefined);
  assert.equal(await follow('第一场的详情', new Date(+now + 1800001)), undefined);
});

async function lotFixture(n) {
  const eventId = 'gd-2026-cn999',
    sessionId = eventId + '-001-001';
  const session = { eventId, sessionId, title: '书画测试专场', sourceUrl: null };
  const lots = [];
  for (const i of [1, 2]) {
    const itemCode = n + i;
    const ref = { lotId: String(800000 + n + i), recordVersion: String(i).repeat(64) };
    const key = 'lot:' + ref.lotId;
    const id = randomUUID();
    await sql.query(
      'INSERT INTO app.release_heads(source_key,current_id,revision) VALUES ($1,$2,1)',
      [key, id],
    );
    await sql.query(
      "INSERT INTO app.release_versions(id,source_key,kind,ref,metadata,revision,status,effective_at,expires_at,approved_at,published_at) VALUES ($1,$2,'lot',$3::jsonb,'{}',0,'published',now()-interval '1 minute',now()+interval '1 day',now(),now())",
      [id, key, JSON.stringify(ref)],
    );
    lots.push({
      ...ref,
      eventId,
      sessionId,
      itemCode,
      title: '花鸟' + i,
      artistName: '示例作者',
      sourceUrl:
        'https://www.cguardian.com/auctions/item-detail?auctionId=' +
        eventId.toUpperCase() +
        '&categoryId=' +
        sessionId.toUpperCase() +
        '&itemCode=' +
        itemCode,
    });
  }
  const choice = {
    ...task('A', []),
    schemaVersion: 2,
    type: 'auction',
    arguments: { ...task('A', []).arguments, lot: { mode: 'recommend' } },
  };
  const flow = { ...task('B', []), schemaVersion: 2 };
  const policy = {
    ...task('C', ['A']),
    schemaVersion: 2,
    bindings: [{ fromTask: 'A', select: 'sessionScopes', as: 'scope' }],
  };
  const selected = {
    schemaVersion: 2,
    taskId: 'A',
    outcome: 'answered',
    data: { kind: 'session_list', mode: 'recommend', total: null, sessions: [session], lots },
    answer: '候选花鸟1、花鸟2',
    sources: [],
  };
  const source = {
    id: 'fixture',
    documentId: 'fixture',
    version: '1',
    excerpt: '本专场允许网络竞投。',
    title: '审核条款',
    url: null,
  };
  const terms = {
    schemaVersion: 2,
    taskId: 'C',
    outcome: 'answered',
    data: {
      kind: 'policy',
      coverage: [
        {
          scope: session,
          lotIds: lots.map((l) => l.lotId),
          lotSources: lots.map((l) => ({
            lotId: l.lotId,
            eligibilityChannel: 'online',
            sourceIds: [source.id],
          })),
          sourceIds: [source.id],
        },
      ],
    },
    answer: '花鸟1、花鸟2适用同一拍场条款',
    sources: [source],
  };
  const process = {
    ...terms,
    taskId: 'B',
    answer: '单独有效的流程事实',
    data: { kind: 'policy', coverage: [] },
  };
  return { choice, flow, policy, selected, terms, process };
}
if (process.env.GARD_LIVE_DISPATCH_PLANNING === '1')
  test('P5-04 real supervisor decides only on explicit grants returned by the policy graph', async () => {
    const { createStructuredModel } = await import('../../apps/api/dist/adapters/deepseek.js');
    const { executeReadTask } = await import('../../apps/api/dist/agent/read-task.js');
    const { choice, selected } = await lotFixture(800);
    const scope = selected.data.sessions[0];
    const [allowed, blocked] = selected.data.lots;
    const candidates = { ...selected, question: '待核验拍品' };
    const plan = buildSynthesis([choice], '不能到现场，推荐适合远程竞投的拍品', false);
    const policy = plan.find((t) => t.type === 'knowledge');
    const synthesis = plan.find((t) => t.type === 'synthesis');
    const text = '本专场允许网络竞投。';
    const clause = {
      id: 'grant',
      documentId: 'chapter',
      title: '竞买须知',
      url: null,
      version: '1',
      excerpt: text,
      text,
      score: 0.8,
      chapter: '参与规则',
      scope: {
        kind: 'session',
        eventId: scope.eventId,
        sessionId: scope.sessionId,
        role: 'buyer',
        channel: 'online',
      },
    };
    const denial = {
      ...clause,
      id: 'exception',
      documentId: 'exception',
      chapter: '单件限制',
      scope: { ...clause.scope, lotId: blocked.lotId },
      text: '本拍品禁止网络竞投。',
    };
    const model = createStructuredModel();
    const deps = {
      model,
      retriever: { retrieve: async () => [clause, denial], chapter: async (anchor) => [anchor] },
    };
    const signal = AbortSignal.timeout(24000);
    const runId = randomUUID();
    const observed = [];
    const options = (taskId) => ({
      signal,
      runtime: {
        owner: { kind: 'chat', runId, taskId },
        reserve: async (kind) => {
          observed.push(kind);
          return true;
        },
      },
    });
    const terms = await executeReadTask(deps, policy, [candidates], options(policy.taskId));
    const result = await executeReadTask(
      deps,
      synthesis,
      [candidates, { ...terms, question: policy.question }],
      options(synthesis.taskId),
    );
    assert.ok(result.answer.includes(allowed.sourceUrl));
    assert.equal(result.answer.includes(blocked.sourceUrl), false);
    assert.deepEqual(result.synthesisChoices, [0]);
    assert.deepEqual(observed, ['tool', 'tool', 'tool', 'tool', 'model']);
    console.log({
      scenario: 'remote',
      observed,
      selected: result.synthesisChoices.length,
      pending: 1,
    });
  });
test('P5-05 restores A then A+C then A+C+B with one source and two lots in one session', async () => {
  const now = new Date();
  const { choice, flow, policy, selected, terms, process } = await lotFixture(100);
  const { run, digest } = await dispatch([choice, flow, policy], now);
  const { conversationId } = await owner.detail(digest, run, now);
  const a = await owner.claimTask(now, 10);
  const b = await successor.claimTask(now, 10);
  assert.ok(await owner.completeTask(run, 'A', a.leaseToken, selected, now));
  const state = async () =>
    (await successor.snapshot(digest, conversationId, now)).previews[0].message;
  assert.match(await state(), /候选花鸟1、花鸟2/);
  const c = await owner.claimTask(now, 10);
  assert.deepEqual(
    c.dependencies.map((t) => t.taskId),
    ['A'],
  );
  const invalid = structuredClone(terms);
  invalid.data.coverage[0].lotIds = ['123'];
  invalid.data.coverage[0].lotSources = [{ lotId: '123', sourceIds: ['fixture'] }];
  await assert.rejects(owner.completeTask(run, 'C', c.leaseToken, invalid, now), /scope/);
  assert.ok(await owner.completeTask(run, 'C', c.leaseToken, terms, now));
  const partial = await state();
  assert.match(partial, /候选花鸟1、花鸟2[\s\S]*适用同一拍场条款/);
  assert.doesNotMatch(partial, /单独有效/);
  assert.ok(await successor.completeTask(run, 'B', b.leaseToken, process, now));
  const {
    rows: [message],
  } = await sql.query(
    "SELECT content,sources FROM app.messages WHERE role='assistant' AND run_id=$1",
    [run],
  );
  assert.match(message.content, /候选花鸟1、花鸟2[\s\S]*适用同一拍场条款[\s\S]*单独有效/);
  assert.deepEqual(message.sources, terms.sources);
  const snapshot = await owner.snapshot(digest, conversationId, now);
  assert.equal(snapshot.previews.length, 0);
  assert.equal(snapshot.data[0].status, 'completed');
});
for (const mode of ['success', 'failed', 'late', 'withdrawn']) {
  test('P5-04 P8-02 P8-03 private policy request, fenced replanning and ' + mode, async () => {
    const now = new Date();
    const { choice, flow, selected, terms, process } = await lotFixture(
      { success: 200, failed: 300, late: 400, withdrawn: 500 }[mode],
    );
    const plan = buildSynthesis([choice, flow], '不能到现场，推荐适合远程参与的拍品', true);
    const { run, digest } = await dispatch(plan, now);
    const a = await owner.claimTask(now, 10);
    const b = await successor.claimTask(now, 10);
    assert.ok(await owner.completeTask(run, 'A', a.leaseToken, selected, now));
    assert.ok(await successor.completeTask(run, 'B', b.leaseToken, process, now));
    const synth = await owner.claimTask(now, 60);
    assert.equal(synth.task.type, 'synthesis');
    let request;
    assert.throws(
      () => synthesize(synth.task, synth.dependencies),
      (error) => {
        if (!(error instanceof NeedsDependency)) return false;
        request = error.request;
        return true;
      },
    );
    const update = (host, request, when = now) =>
      host.requestDependency(run, synth.task.taskId, synth.leaseToken, request, when);
    for (const patch of [
      { fromTask: synth.task.taskId },
      { fromTask: 'B' },
      { target: 'ingestion' },
      { tool: 'publish' },
    ])
      assert.equal(await update(owner, { ...request, ...patch }), false);
    const later = new Date(+now + 30001);
    if (mode === 'withdrawn') {
      await sql.query('UPDATE app.release_heads SET current_id=NULL WHERE source_key=$1', [
        'lot:' + selected.data.lots[0].lotId,
      ]);
      assert.equal(await update(owner, request), true);
      assert.equal(await update(successor, request), false);
      const state = await sql.query(
        'SELECT status,lease_token FROM app.workflow_tasks WHERE run_id=$1 AND task_id=$2',
        [run, synth.task.taskId],
      );
      assert.deepEqual(state.rows, [{ status: 'failed', lease_token: null }]);
      assert.equal(
        (await sql.query('SELECT * FROM app.workflow_tasks WHERE run_id=$1', [run])).rowCount,
        3,
      );
    } else if (mode === 'late') {
      assert.deepEqual(
        await Promise.all([
          update(owner, request, later),
          update(successor, { ...request, fromTask: 'synthesis' }, later),
        ]),
        [false, false],
      );
      await owner.expireResponses(later);
      assert.equal(
        (await sql.query('SELECT * FROM app.workflow_tasks WHERE run_id=$1', [run])).rowCount,
        3,
      );
    } else {
      const outcomes = await Promise.all([update(owner, request), update(successor, request)]);
      assert.equal(outcomes.filter(Boolean).length, 1);
      const lookup = await owner.claimTask(now, 5);
      assert.equal(lookup.task.type, 'knowledge');
      assert.equal(lookup.task.visibility, 'internal');
      assert.deepEqual(lookup.task.dependsOn, ['A']);
      assert.ok(
        await owner.completeTask(
          run,
          lookup.task.taskId,
          lookup.leaseToken,
          { ...terms, taskId: lookup.task.taskId },
          now,
        ),
      );
      const rerun = await successor.claimTask(now, 5);
      assert.equal(rerun.task.planRevision, 2);
      assert.equal(rerun.task.combine.policy, lookup.task.taskId);
      const before = (await owner.events(digest, run, 0, now)).data;
      assert.doesNotMatch(JSON.stringify(before), /花鸟|候选|审核条款|适用同一/);
      if (mode === 'success') {
        const answer = synthesize(rerun.task, rerun.dependencies, [0, 1]);
        await assert.rejects(
          successor.completeTask(
            run,
            rerun.task.taskId,
            rerun.leaseToken,
            { ...answer, answer: '未核实的改写' },
            now,
          ),
          /Unverified synthesis/,
        );
        assert.ok(
          await successor.completeTask(run, rerun.task.taskId, rerun.leaseToken, answer, now),
        );
      } else
        assert.ok(await successor.failTask(run, rerun.task.taskId, rerun.leaseToken, false, now));
    }
    const {
      rows: [message],
    } = await sql.query("SELECT content FROM app.messages WHERE role='assistant' AND run_id=$1", [
      run,
    ]);
    assert.match(message.content, /单独有效的流程事实/);
    if (mode === 'success')
      assert.match(message.content, /已核实支持远程参与[\s\S]*花鸟1[\s\S]*花鸟2/);
    else assert.doesNotMatch(message.content, /花鸟|候选/);
    assert.doesNotMatch(message.content, /候选|适用同一/);
  });
}
