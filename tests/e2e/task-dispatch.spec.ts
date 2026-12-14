import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import {
  conditionalQuestion,
  dispatchExamples,
  dispatchQuestion,
  scopedQuestion,
  formDispatchQuestion,
} from './support/business-provider.mjs';
import { isolatedDatabase } from './support/isolated-database.mjs';
import { observeConversationStream } from './support/conversation-stream';

const { Client } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg');
const provider = 'http://127.0.0.1:3102/_e2e/dispatch';
const [answerA, answerB, answerC] = [
  dispatchExamples.A[1],
  dispatchExamples.B[1],
  dispatchExamples.C[1],
];

test.describe.configure({ mode: 'default' });
test.beforeEach(async ({ request }) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  await control(request, 'reset');
});
test.afterEach(async ({ request }) => {
  if (process.env.GARD_E2E_DATABASE_URL) {
    await control(request, 'release-A');
    await control(request, 'release-B');
  }
});

async function control(request: APIRequestContext, action: string) {
  const response = await request.post(provider + '/' + action);
  expect(response.ok()).toBe(true);
  return (await response.json()).arrivals as string[];
}

async function start(page: Page, question: string) {
  await observeConversationStream(page);
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversation = new URL(page.url()).pathname.replace('/chat/', '/api/conversations/');
  await page.getByRole('textbox', { name: '聊天消息' }).fill(question);
  const accepted = page.waitForResponse(
    (r) =>
      r.request().method() === 'POST' && new URL(r.url()).pathname === conversation + '/messages',
  );
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const response = await accepted;
  expect(response.status()).toBe(202);
  const { runId } = await response.json();
  expect(runId).toEqual(expect.any(String));
  return { runId: runId as string, conversation };
}

async function assistantMessages(page: Page, conversation: string, id: string) {
  const res = await page.request.get(conversation + '/messages');
  expect(res.ok()).toBe(true);
  const { data } = await res.json();
  return data.filter(
    (m: { role: string; runId: string }) => m.role === 'assistant' && m.runId === id,
  ) as { id: string; content: string }[];
}

async function withDatabase<T>(callback: (db: InstanceType<typeof Client>) => Promise<T>) {
  const db = new Client({ connectionString: isolatedDatabase(process.env.GARD_E2E_DATABASE_URL) });
  await db.connect();
  try {
    return await callback(db);
  } finally {
    await db.end();
  }
}

function taskPreviews(page: Page, runId: string) {
  return page.evaluate(
    (id) =>
      window.streamProbe.connections
        .flatMap((c) => c.events)
        .filter((e) => e.runId === id && e.type.startsWith('answer.preview')),
    runId,
  );
}

function expectAnswersInOrder(text: string, answers: string[]) {
  let previous = -1;
  for (const answer of answers) {
    const position = text.indexOf(answer);
    expect(position).toBeGreaterThan(previous);
    expect(text.lastIndexOf(answer)).toBe(position);
    previous = position;
  }
}

test('binds the catalogue session before retrieval and excludes a higher scoring unrelated fee', async ({
  page,
}) => {
  const { runId, conversation } = await start(page, scopedQuestion);
  await expect
    .poll(async () => (await assistantMessages(page, conversation, runId))[0]?.content)
    .toContain('2300元');
  const [message] = await assistantMessages(page, conversation, runId);
  expect(message!.content).toContain('墨韵清赏');
  expect(message!.content).not.toMatch(/9999|sessionScopes|schemaVersion/);
  const rows = await withDatabase(
    async (db) =>
      (
        await db.query(
          'SELECT plan,result FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
          [runId],
        )
      ).rows,
  );
  expect(rows[1].plan.bindings).toEqual([{ fromTask: 'A', select: 'sessionScopes', as: 'scope' }]);
  expect(rows[1].result.data.coverage[0].scope.sessionId).toBe('demo-session-autumn-ink');
  expect(rows[1].result.sources.map((s: { id: string }) => s.id)).toEqual(['ink']);
});

for (const [title, expected] of [
  ['墨韵清赏', 'answered'],
  ['玉色流光', 'insufficient_evidence'],
  ['未收录场次', 'no_match'],
] as const) {
  test('conditional consultation and private catalogue step — ' + expected, async ({ page }) => {
    const { runId, conversation } = await start(page, conditionalQuestion(title));
    const card = page.getByRole('region', { name: '参拍咨询预约' });
    const state = () =>
      withDatabase(
        async (db) =>
          (
            await db.query(
              'SELECT task_id,status,attempts,result,plan FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
              [runId],
            )
          ).rows,
      );
    const missing = expected === 'insufficient_evidence';
    await expect
      .poll(async () => (await state()).map((t) => t.status), { timeout: 13000 })
      .toEqual(['succeeded', 'succeeded', missing ? 'waiting_input' : 'skipped']);
    const [a, b, c] = await state();
    expect(a.result.data.kind).toBe('session_list');
    expect(b.result.outcome).toBe(expected);
    expect(c.plan.runWhen).toEqual({ task: 'B', outcomes: ['insufficient_evidence'] });
    if (missing) {
      await expect(card).toBeVisible();
      const form = await (await page.request.get('/api/runs/' + runId + '/form')).json();
      expect(form.data.fields.auctionSessionId).toBe('demo-session-autumn-jade');
      expect(form.data.fields.consent).not.toBe(true);
      await page.reload();
      await expect(card).toBeVisible();
      await expect(page.getByRole('list', { name: '消息历史' })).toContainText('未能确认');
    } else {
      expect(c.attempts).toBe(0);
      await expect(card).not.toBeVisible();
      await expect
        .poll(async () => (await assistantMessages(page, conversation, runId)).length)
        .toEqual(1);
      const [message] = await assistantMessages(page, conversation, runId);
      expect(message!.content).toContain(expected === 'answered' ? '2300元' : '未定位');
      expect(message!.content).not.toMatch(
        /内部定位步骤|预约核对保证金|演示 A 厅|session_detail|condition_not_met/,
      );
    }
    const previews = await withDatabase(
      async (db) =>
        (
          await db.query(
            "SELECT task_id,message FROM app.run_events WHERE run_id=$1 AND type LIKE 'answer.preview%' ORDER BY seq",
            [runId],
          )
        ).rows,
    );
    expect(previews.map((p) => p.task_id)).not.toContain('A');
    expect(JSON.stringify(previews)).not.toMatch(/内部定位步骤|演示 A 厅|演示 B 厅/);
    expect(
      await withDatabase(
        async (db) =>
          (await db.query('SELECT id FROM app.form_drafts WHERE run_id=$1', [runId])).rowCount,
      ),
    ).toBe(missing ? 1 : 0);
  });
}

for (const failB of [false, true]) {
  test(
    failB
      ? 'retries the failed B in place without repeating A or C'
      : 'two workers publish A and its dependent C while independent B is still running',
    async ({ page, request }) => {
      const { runId, conversation } = await start(page, dispatchQuestion);
      const history = page.getByRole('list', { name: '消息历史' });
      // Both HTTP retrievals must be in flight while both worker processes have exactly one slot.
      await expect.poll(async () => (await control(request, 'state')).sort()).toEqual(['A', 'B']);
      await control(request, 'release-A');
      await expect(history).toContainText(answerA);
      await expect
        .poll(() =>
          withDatabase(
            async (db) =>
              (
                await db.query(
                  'SELECT status FROM app.workflow_tasks WHERE run_id = $1 AND task_id = $2',
                  [runId, 'C'],
                )
              ).rows[0]?.status,
          ),
        )
        .toBe('succeeded');
      expect(await control(request, 'state')).toHaveLength(3);
      await expect(history).toContainText(answerC);
      await expect(history).not.toContainText(answerB);
      await expect
        .poll(async () => (await taskPreviews(page, runId)).map((e) => e.taskId))
        .toEqual(['A', 'C']);
      const [first, second] = await taskPreviews(page, runId);
      expect(first!.message).toContain(answerA);
      expect(first!.message).not.toContain(answerC);
      expectAnswersInOrder(second!.message!, [answerA, answerC]);
      expect(second!.message).not.toContain(answerB);
      await control(request, failB ? 'fail-B' : 'release-B');
      await expect
        .poll(async () => (await assistantMessages(page, conversation, runId)).length, {
          timeout: 12_000,
        })
        .toBe(1);
      const initialMessages = await assistantMessages(page, conversation, runId);
      expect(initialMessages).toHaveLength(1);
      const savedId = initialMessages[0]!.id;
      let bBeforeRetry = 0;
      if (failB) {
        const partial = initialMessages[0]!.content;
        expect(partial).not.toContain(answerB);
        expectAnswersInOrder(partial, [answerA, answerC]);
        expect(partial.slice(partial.indexOf(answerC) + answerC.length)).toMatch(
          /失败|重试|未能|暂时|不可用/,
        );
        bBeforeRetry = (await control(request, 'recover-B')).filter((id) => id === 'B').length;
        const retryPath = '**/api/runs/' + runId + '/retry-question';
        const retryButton = page.getByRole('button', { name: '只重试回答', exact: true });
        await expect(retryButton).toBeEnabled();
        const bubble = history.locator('.message-assistant').filter({ hasText: answerA });
        const originalBubble = await bubble.elementHandle();
        expect(originalBubble).not.toBeNull();
        await page.route(retryPath, async (route) => {
          expect(route.request().postDataJSON()).toMatchObject({
            requestId: expect.any(String),
            taskId: 'B',
          });
          const [one, two] = await Promise.all([route.fetch(), route.fetch()]);
          for (const attempt of [one, two]) {
            expect([200, 202]).toContain(attempt.status());
            expect((await attempt.json()).data.id).toBe(runId);
          }
          await route.fulfill({ response: one });
        });
        await retryButton.click();
        await expect
          .poll(async () => (await control(request, 'state')).filter((id) => id === 'B').length)
          .toBe(bBeforeRetry + 1);
        // A and C remain visible in their original bubble while B is being retried.
        await expect(bubble).toHaveCount(1);
        await expect(bubble).toContainText(answerC);
        expect(await originalBubble!.evaluate((node) => node.isConnected)).toBe(true);
        await control(request, 'release-B');
        await expect(history).toContainText(answerB);
        await expect(bubble).toHaveCount(1);
        await expect
          .poll(() => originalBubble!.evaluate((node) => node.textContent))
          .toContain(answerB);
        await originalBubble!.dispose();
        await page.unroute(retryPath);
      }
      await expect
        .poll(async () => (await assistantMessages(page, conversation, runId))[0]?.content)
        .toContain(answerB);
      const finalMessages = await assistantMessages(page, conversation, runId);
      expect(finalMessages).toHaveLength(1);
      expect(finalMessages[0]!.id).toBe(savedId);
      const text = finalMessages[0]!.content;
      expectAnswersInOrder(text, [answerA, answerC, answerB]);
      await expect
        .poll(async () => (await taskPreviews(page, runId)).map((e) => e.taskId).filter(Boolean))
        .toEqual(failB ? ['A', 'C', 'B', 'B'] : ['A', 'C', 'B']);
      const previews = await taskPreviews(page, runId);
      expect(previews.at(-1)!.message).toBe(text);
      const arrivals = await control(request, 'state');
      expect(arrivals.filter((id) => id === 'B')).toHaveLength(bBeforeRetry + 1);
      expect(arrivals.filter((id) => id === 'A')).toHaveLength(1);
      expect(arrivals.filter((id) => id === 'C')).toHaveLength(1);
      expect(
        await withDatabase(
          async (db) =>
            (
              await db.query(
                'SELECT task_id, attempts FROM app.workflow_tasks WHERE run_id=$1 ORDER BY display_order',
                [runId],
              )
            ).rows,
        ),
      ).toEqual([
        { task_id: 'A', attempts: 1 },
        { task_id: 'B', attempts: expect.any(Number) },
        { task_id: 'C', attempts: 1 },
      ]);
      await page.reload();
      const restored = history.locator('.message-assistant').filter({ hasText: answerA });
      await expect(restored).toHaveCount(1);
      expectAnswersInOrder(await restored.locator(':scope > p').innerText(), [
        answerA,
        answerC,
        answerB,
      ]);
    },
  );
}

test('publishes B before the first planned task and restores it across a mid-run refresh', async ({
  page,
  request,
}) => {
  const { runId, conversation } = await start(page, dispatchQuestion);
  const history = page.getByRole('list', { name: '消息历史' });
  await expect.poll(async () => (await control(request, 'state')).sort()).toEqual(['A', 'B']);
  await control(request, 'release-B');
  await expect(history).toContainText(answerB);
  await expect
    .poll(async () => (await taskPreviews(page, runId)).map((event) => event.taskId))
    .toEqual(['B']);
  await page.reload();
  await expect(history).toContainText(answerB);
  await expect(history).not.toContainText(answerA);
  expect((await control(request, 'state')).sort()).toEqual(['A', 'B']);
  await control(request, 'release-A');
  await expect(history).toContainText(answerC);
  await expect
    .poll(async () => (await assistantMessages(page, conversation, runId)).length)
    .toBe(1);
  const [message] = await assistantMessages(page, conversation, runId);
  expectAnswersInOrder(message!.content, [answerB, answerA, answerC]);
});

test('an independent task completes and publishes during a same-run consultation wait, then survives submission', async ({
  page,
  request,
}) => {
  const { runId, conversation } = await start(page, formDispatchQuestion);
  const card = page.getByRole('region', { name: '参拍咨询预约' });
  await expect(card).toBeVisible();
  await expect.poll(async () => await control(request, 'state')).toEqual(['B']);
  await control(request, 'release-B');
  await expect
    .poll(() =>
      withDatabase(
        async (db) =>
          (
            await db.query('SELECT status FROM app.workflow_tasks WHERE run_id=$1 AND task_id=$2', [
              runId,
              'B',
            ])
          ).rows[0]?.status,
      ),
    )
    .toBe('succeeded');
  await expect(page.getByRole('list', { name: '消息历史' })).toContainText(answerB);
  await page.reload();
  await expect(card).toBeVisible();
  await expect(page.getByRole('list', { name: '消息历史' })).toContainText(answerB);
  const form = async () =>
    (await (await page.request.get('/api/runs/' + runId + '/form')).json()).data;
  const draft = await form();
  const path = '/api/runs/' + runId + '/resume';
  const send = (data: Record<string, unknown>) =>
    page.request.post(path, { headers: { Origin: new URL(page.url()).origin }, data });
  expect(
    (
      await send({
        action: 'update',
        requestId: randomUUID(),
        interruptId: (await (await page.request.get('/api/runs/' + runId)).json()).data.interruptId,
        expectedVersion: draft.version,
        fields: {
          name: '演示访客',
          contact: 'visitor@example.test',
          question: '我想了解预展',
          auctionSessionId: 'demo-session-autumn-ink',
          consent: true,
        },
      })
    ).status(),
  ).toBe(202);
  await expect.poll(async () => (await form()).status).toBe('ready');
  const run = async () => (await (await page.request.get('/api/runs/' + runId)).json()).data;
  await expect.poll(async () => (await run()).status).toBe('waiting_input');
  const confirm = {
    action: 'confirm',
    confirmed: true,
    requestId: randomUUID(),
    expectedVersion: (await form()).version,
    interruptId: (await run()).interruptId,
  };
  expect((await send(confirm)).status()).toBe(202);
  await expect.poll(async () => (await form()).status).toBe('submitted');
  expect((await send(confirm)).status()).toBe(200);
  await expect.poll(async () => (await run()).status).toBe('completed');
  const answers = await assistantMessages(page, conversation, runId);
  const combined = answers.filter((m) => m.content.includes(answerB));
  expect(combined).toHaveLength(1);
  expect(combined[0]!.content.slice(0, combined[0]!.content.indexOf(answerB))).toMatch(
    /已保存|已提交|已登记|DEMO-/,
  );
  expect(
    await withDatabase(
      async (db) =>
        (
          await db.query('SELECT COUNT(*)::int AS count FROM app.consultations WHERE draft_id=$1', [
            draft.id,
          ])
        ).rows[0].count,
    ),
  ).toBe(1);
  expect(await control(request, 'state')).toEqual(['B']);
});
