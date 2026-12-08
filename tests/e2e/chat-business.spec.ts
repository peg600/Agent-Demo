import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { isolatedDatabase } from './support/isolated-database.mjs';
import { observeConversationStream } from './support/conversation-stream';
import {
  formDraftResponseSchema,
  knowledgeUnavailableAnswer,
  messageListResponseSchema,
  readyHealthSchema,
  resumeFormSchema,
  resumeRunResponseSchema,
  sendMessageResponseSchema,
  sendMessageSchema,
  workflowRunResponseSchema,
  workflowRunsResponseSchema,
} from '../../packages/contracts/dist/index.js';

const initialMessage = '我想预约参拍咨询';
const mixedMessage = '我叫演示访客。保证金什么时候退？';
const depositClause = '演示保证金将在拍卖会结束后七个工作日内退还。';
const provider = 'http://127.0.0.1:3102';
const sessionId = 'demo-session-autumn-ink';
const contactMessage = '联系方式是 visitor@example.test。咨询内容是如何参加本地演示拍卖？';
const rejectedMixedMessage = '我的电话是12345。请推荐北京的书画拍场';
const { Client } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg');

// These scenarios share the real worker processes and a switchable retrieval fixture.
test.describe.configure({ mode: 'default' });
test.afterEach(async ({ request }) => {
  if (process.env.GARD_E2E_DATABASE_URL)
    expect((await request.post(`${provider}/_e2e/allow-retrieval`)).ok()).toBe(true);
});

async function listRuns(page: Page, conversationId: string) {
  const response = await page.request.get(`/api/conversations/${conversationId}/runs`);
  expect(response.status()).toBe(200);
  return workflowRunsResponseSchema.parse(await response.json()).data;
}

async function readRun(page: Page, runId: string) {
  const response = await page.request.get(`/api/runs/${runId}`);
  expect(response.status()).toBe(200);
  return workflowRunResponseSchema.parse(await response.json()).data;
}

async function readDraft(page: Page, runId: string) {
  const response = await page.request.get(`/api/runs/${runId}/form`);
  expect(response.status()).toBe(200);
  return formDraftResponseSchema.parse(await response.json()).data;
}

async function storedExecution(runId: string) {
  const db = new Client({ connectionString: isolatedDatabase(process.env.GARD_E2E_DATABASE_URL) });
  await db.connect();
  try {
    const { rows } = await db.query(
      `SELECT graph_version, execution_mode, checkpoint_id,
              (SELECT COUNT(*)::int FROM app.idempotency_requests
               WHERE run_id = r.id AND scope = 'form.update') AS form_updates
         FROM app.workflow_runs r WHERE id = $1`,
      [runId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  } finally {
    await db.end();
  }
}

test('enters chat from home once, resumes on return and isolates expired visitor history', async ({
  page,
  context,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
  });
  await page.goto('/');
  const start = page.getByRole('button', { name: '开始咨询' });
  await expect(start).toBeVisible();
  await expect(page.getByRole('link', { name: '拍场目录' })).toHaveCount(0);
  expect(writes).toEqual([]);
  await start.click();
  await expect(page.getByRole('textbox', { name: '聊天消息' })).toBeVisible();
  const original = new URL(page.url()).pathname;
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(original + '$'));
  expect(writes).toEqual(['/api/visitor-session', '/api/conversations']);
  await context.clearCookies();
  await page.goto(original);
  await start.click();
  await expect(page.getByRole('textbox', { name: '聊天消息' })).toBeVisible();
  expect(new URL(page.url()).pathname).not.toBe(original);
  const history = await page.request.get(original.replace('/chat/', '/api/conversations/'));
  expect(history.status()).toBe(404);
});

test('publishes the reviewed FAQ preview and renders a single final message with its source', async ({
  page,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  await observeConversationStream(page);
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.getByRole('textbox', { name: '聊天消息' }).fill('本地演示怎么查看拍卖图录？');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();

  const preview = '可以从演示拍场详情打开该场的图录。';
  const details = '在图录列表中选择拍品即可查看演示详情。';
  const history = page.getByRole('list', { name: '消息历史' });
  await expect(history.getByText(details, { exact: false })).toHaveCount(1, { timeout: 10_000 });
  const timing = () =>
    page.evaluate(() =>
      performance.getEntriesByName('gard.chat.first_useful_answer').map(({ duration }) => duration),
    );
  await expect.poll(timing).toHaveLength(1);
  expect((await timing())[0]).toBeLessThan(10_000);

  const [run] = await listRuns(page, conversationId);
  expect(run).toMatchObject({ status: 'completed' });
  const events = await page.evaluate(() => window.streamProbe.connections.flatMap((c) => c.events));
  expect(events.filter(({ type }) => type.startsWith('answer.'))).toMatchObject([
    { type: 'answer.preview', message: preview },
    { type: 'answer.delta', message: `${preview}\n\n${details}` },
  ]);
  const stored = await page.request.get(`/api/conversations/${conversationId}/messages`);
  expect(messageListResponseSchema.parse(await stored.json()).data).toContainEqual(
    expect.objectContaining({
      role: 'assistant',
      content: `${preview}\n\n${details}`,
      sources: [expect.objectContaining({ title: '演示图录使用说明', version: 'e2e-1' })],
    }),
  );
});

test('ends the visible wait when the real worker reaches the read-only response deadline', async ({
  page,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page
    .getByRole('textbox', { name: '聊天消息' })
    .fill('请对比线上线下参拍手续，并解释异地买家的提货安排');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const timeoutTiming = () =>
    page.evaluate(() =>
      performance
        .getEntriesByName('gard.chat.response_wait_timeout')
        .map(({ duration }) => duration),
    );
  await expect.poll(timeoutTiming, { timeout: 17_000 }).toHaveLength(1);
  expect((await timeoutTiming())[0]).toBeLessThan(16_000);
  expect(
    await page.evaluate(() => performance.getEntriesByName('gard.chat.first_useful_answer')),
  ).toHaveLength(0);
  await expect
    .poll(async () => (await listRuns(page, conversationId)).at(0))
    .toMatchObject({ status: 'failed', errorCode: 'RUN_TIMEOUT' });
});

test('replays B in full from the conversation cursor after losing the connection between A and B', async ({
  page,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  test.setTimeout(45_000);
  await observeConversationStream(page);
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  const ask = async (value: string) => {
    await page.getByRole('textbox', { name: '聊天消息' }).fill(value);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
  };
  await ask(initialMessage);
  const card = page.getByRole('region', { name: '参拍咨询预约' });
  await expect(card).toBeVisible();
  const [form] = await listRuns(page, conversationId);
  const before = await readDraft(page, form!.id);
  const db = new Client({ connectionString: isolatedDatabase(process.env.GARD_E2E_DATABASE_URL) });
  await db.connect();
  try {
    // Hold only the first claim of the read-only child. A can commit its
    // draft, waiting event and new queued B in the normal transaction.
    await db.query(`CREATE FUNCTION app.e2e_gate_child_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.conversation_id = TG_ARGV[0]::uuid THEN
          PERFORM pg_advisory_xact_lock(2061127, 24);
        END IF;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER e2e_gate_child_claim BEFORE UPDATE OF status ON app.workflow_runs
      FOR EACH ROW WHEN (OLD.status = 'queued' AND NEW.status = 'running'
                         AND NEW.graph_version = 'agent-v2' AND NEW.execution_mode = 'read_only')
      EXECUTE FUNCTION app.e2e_gate_child_claim('${conversationId}')`);
    await db.query('SELECT pg_advisory_lock(2061127, 24)');
    const streamPath = `**/api/conversations/${conversationId}/events*`;
    const releaseReconnect = Promise.withResolvers<void>();
    try {
      await ask(mixedMessage);
      await expect(card.getByText('演示访客', { exact: true })).toBeVisible();
      const waiting = () =>
        page.evaluate(
          (id) =>
            window.streamProbe.connections
              .flatMap((c) => c.events)
              .filter((e) => e.runId === id && e.type === 'run.waiting_input'),
          form!.id,
        );
      await expect.poll(waiting).toHaveLength(2);
      const child = (await listRuns(page, conversationId)).find((r) => r.id !== form!.id)!;
      expect(child).toMatchObject({ status: 'queued', lastEventSequence: 0 });
      const updated = await readDraft(page, form!.id);
      expect(updated).toMatchObject({ version: before.version + 1, fields: { name: '演示访客' } });

      // Hold subsequent HTTP subscriptions while the real worker finishes B.
      await page.route(streamPath, async (route) => {
        await releaseReconnect.promise;
        await route.continue();
      });
      // A task-backed form can publish its updated prompt just after run.waiting_input.
      // Disconnect only once the browser has consumed A's entire committed prefix.
      const formEnd = (await readRun(page, form!.id)).lastEventSequence;
      await expect
        .poll(() => page.evaluate(() => window.streamProbe.connections[0]?.events.at(-1)?.seq))
        .toBe(formEnd);
      const cut = await page.evaluate(() => {
        const last = window.streamProbe.connections[0]!.events.at(-1)!;
        window.streamProbe.disconnect();
        return last.conversationSeq;
      });
      await db.query('SELECT pg_advisory_unlock(2061127, 24)');
      await expect.poll(async () => (await readRun(page, child.id)).status).toBe('completed');
      const messages = messageListResponseSchema.parse(
        await (await page.request.get(`/api/conversations/${conversationId}/messages`)).json(),
      ).data;
      const answers = messages.filter((m) => m.runId === child.id && m.role === 'assistant');
      expect(answers).toHaveLength(1);
      expect(answers[0]!.content).toContain(depositClause);

      releaseReconnect.resolve();
      const subscriptions = () => page.evaluate(() => window.streamProbe.connections);
      await expect
        .poll(async () => (await subscriptions()).at(-1)?.events.at(-1)?.type)
        .toBe('run.completed');
      const streams = await subscriptions();
      expect(streams).toHaveLength(2);
      expect(streams[1]!.after).toBe(cut);
      expect(streams[1]!.events[0]).toMatchObject({
        runId: child.id,
        type: 'run.started',
        conversationSeq: cut + 1,
      });
      expect(streams[1]!.events.filter((e) => e.type === 'answer.delta')).toMatchObject([
        { runId: child.id, message: answers[0]!.content },
      ]);
      const history = page.getByRole('list', { name: '消息历史' });
      await expect(
        history.locator('.message-assistant > p').filter({ hasText: depositClause }),
      ).toHaveCount(1);
      await expect(history.getByText(mixedMessage, { exact: true })).toHaveCount(1);
      expect(await readDraft(page, form!.id)).toEqual(updated);
      expect(await listRuns(page, conversationId)).toHaveLength(2);
    } finally {
      releaseReconnect.resolve();
      await page.unroute(streamPath);
    }
  } finally {
    await db.query('SELECT pg_advisory_unlock_all()');
    await db.query('DROP TRIGGER IF EXISTS e2e_gate_child_claim ON app.workflow_runs');
    await db.query('DROP FUNCTION IF EXISTS app.e2e_gate_child_claim()');
    await db.end();
  }
});

test('idles the conversation stream for two minutes and reconnects when a draft is edited', async ({
  page,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  test.setTimeout(160_000);
  await observeConversationStream(page);
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.getByRole('textbox', { name: '聊天消息' }).fill(initialMessage);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const card = page.getByRole('region', { name: '参拍咨询预约' });
  await expect(card).toBeVisible();
  const [form] = await listRuns(page, conversationId);
  const before = await readDraft(page, form!.id);
  const idleFrom = Date.now();
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window.streamProbe.connections[0]?.idle && window.streamProbe.connections[0]?.closed,
        ),
      { timeout: 130_000, intervals: [1000] },
    )
    .toBe(true);
  expect(Date.now() - idleFrom).toBeGreaterThan(115_000);
  const initial = await page.evaluate(() => window.streamProbe.connections);
  expect(initial).toHaveLength(1);
  const cut = initial[0]!.events.at(-1)!.conversationSeq;
  await card.getByLabel('感兴趣的拍场').selectOption(sessionId);
  await expect
    .poll(async () => (await readDraft(page, form!.id)).fields.auctionSessionId)
    .toBe(sessionId);
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.streamProbe.connections[1]?.events.some(
          (event) => event.type === 'run.waiting_input',
        ),
      ),
    )
    .toBe(true);
  expect(await page.evaluate(() => window.streamProbe.connections.map((s) => s.after))).toEqual([
    0,
    cut,
  ]);
  expect((await readDraft(page, form!.id)).version).toBe(before.version + 1);
});

test('records an empty knowledge result separately from a substantive answer', async ({ page }) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await page.getByRole('textbox', { name: '聊天消息' }).fill('拍卖图录是什么？');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const history = page.getByRole('list', { name: '消息历史' });
  await expect(history.getByText(knowledgeUnavailableAnswer, { exact: true })).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => performance.getEntriesByName('gard.chat.no_evidence').length))
    .toBe(1);
  expect(
    await page.evaluate(() => performance.getEntriesByName('gard.chat.first_useful_answer').length),
  ).toBe(0);
});

test('uses the low-confidence model rerank on the fast path and cites the selected source', async ({
  page,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await page.getByRole('textbox', { name: '聊天消息' }).fill('拍卖预展是什么？');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const history = page.getByRole('list', { name: '消息历史' });
  await expect(
    history
      .locator('.message-assistant > p')
      .and(page.getByText('演示预展是正式开拍前供访客现场查看拍品的活动。', { exact: true })),
  ).toHaveCount(1);
  await history.getByText('回答来源（1）', { exact: true }).click();
  await expect(history.getByText('演示预展须知', { exact: false })).toBeVisible();
  await expect(history.getByText('演示保证金须知', { exact: false })).toHaveCount(0);
});

test('continues serving reviewed FAQ and live catalogue results during a retrieval outage', async ({
  page,
  request,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  expect((await request.post(`${provider}/_e2e/block-retrieval`)).ok()).toBe(true);
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  const ask = async (question: string) => {
    await page.getByRole('textbox', { name: '聊天消息' }).fill(question);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
  };
  const history = page.getByRole('list', { name: '消息历史' });
  await ask('拍卖预展是什么？');
  await expect(history.getByText('本次知识查询暂不可用，请稍后重试。')).toBeVisible();
  await ask('本地演示怎么查看拍卖图录？');
  await expect(
    history.getByText('在图录列表中选择拍品即可查看演示详情。', { exact: false }),
  ).toBeVisible();
  await ask('请推荐北京的书画拍场');
  await expect(history.locator(`a[href="/sessions/${sessionId}"]`).first()).toBeVisible();
  expect((await request.post(`${provider}/_e2e/allow-retrieval`)).ok()).toBe(true);
  await ask('拍卖预展是什么？');
  await expect(
    history
      .locator('.message-assistant > p')
      .filter({ hasText: '演示预展是正式开拍前供访客现场查看拍品的活动。' }),
  ).toBeVisible();
});

test('saves one mixed message, resumes its form and retries only the failed answer', async ({
  page,
  request,
}) => {
  test.skip(
    !process.env.GARD_E2E_DATABASE_URL,
    'Requires the isolated PostgreSQL test environment',
  );
  test.setTimeout(60_000);

  const ready = await request.get('/health/ready');
  expect(ready.status()).toBe(200);
  expect(readyHealthSchema.parse(await ready.json())).toMatchObject({
    status: 'ready',
    checks: {
      database: 'ok',
      databaseSchema: 'ok',
      checkpointDatabase: 'ok',
      checkpointSchema: 'ok',
      sessionConfig: 'ok',
      modelConfig: 'ok',
    },
  });
  const block = await request.post(`${provider}/_e2e/block-retrieval`);
  expect(block.ok()).toBe(true);

  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  const messagesPath = `/api/conversations/${conversationId}/messages`;

  const composer = page.getByRole('textbox', { name: '聊天消息' });
  const draftCard = page.getByRole('region', { name: '参拍咨询预约' });
  await composer.fill(initialMessage);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(draftCard).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(1);
  await expect(draftCard.getByText(/待补充.*称呼/)).toBeVisible();
  await expect(draftCard.getByLabel('感兴趣的拍场')).toBeVisible();
  const initialRuns = await listRuns(page, conversationId);
  expect(initialRuns).toHaveLength(1);
  const formRun = initialRuns[0]!;
  expect(formRun).toMatchObject({ status: 'waiting_input', formDraftId: expect.any(String) });
  const before = await readDraft(page, formRun.id);
  expect(before.fields.name).toBeNull();

  // Forward the POST to the real app, but simulate losing its acceptance response in transit.
  let acceptMixed = false;
  let originalRequest: ReturnType<typeof sendMessageSchema.parse> | undefined;
  let originalResponse: ReturnType<typeof sendMessageResponseSchema.parse> | undefined;
  await page.route(`**${messagesPath}`, async (route) => {
    if (route.request().method() !== 'POST' || acceptMixed) {
      await route.continue();
      return;
    }
    acceptMixed = true;
    originalRequest = sendMessageSchema.parse(route.request().postDataJSON());
    const committed = await route.fetch();
    expect(committed.status()).toBe(202);
    originalResponse = sendMessageResponseSchema.parse(await committed.json());
    await route.abort('connectionreset');
  });

  await composer.fill(mixedMessage);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const resend = page.getByRole('button', { name: '重试发送', exact: true });
  await expect(resend).toBeEnabled();
  expect(originalRequest?.content).toBe(mixedMessage);
  expect(originalResponse).toMatchObject({ duplicate: false, runId: formRun.id });

  const retriedPost = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === messagesPath,
  );
  await resend.click();
  const duplicate = await retriedPost;
  expect(duplicate.status()).toBe(200);
  expect(sendMessageSchema.parse(duplicate.request().postDataJSON())).toEqual(originalRequest);
  expect(sendMessageResponseSchema.parse(await duplicate.json())).toMatchObject({
    duplicate: true,
    runId: formRun.id,
    data: { id: originalResponse?.data.id },
  });
  await page.unroute(`**${messagesPath}`);

  const retryAnswer = page.getByRole('button', { name: '只重试回答', exact: true });
  await expect(retryAnswer).toBeEnabled({ timeout: 15_000 });
  await expect(draftCard.getByText('演示访客', { exact: true })).toBeVisible();
  const runs = await listRuns(page, conversationId);
  expect(runs).toHaveLength(2);
  expect(runs.find((run) => run.id === formRun.id)).toMatchObject({
    status: 'waiting_input',
    formDraftId: before.id,
  });
  const followUp = runs.find((run) => run.userMessageId === originalResponse?.data.id)!;
  expect(followUp.id).not.toBe(formRun.id);
  expect(followUp).toMatchObject({
    status: 'failed',
    formDraftId: null,
    errorCode: 'CHAT_QUESTION_FAILED',
    retryableQuestion: true,
  });
  expect(Date.parse(followUp.responseDeadlineAt!)).toBe(
    Date.parse(originalResponse!.data.createdAt) + 15_000,
  );
  const updated = await readDraft(page, formRun.id);
  expect(updated).toMatchObject({
    id: before.id,
    version: before.version + 1,
    fields: { ...before.fields, name: '演示访客' },
    receipt: null,
  });
  const waitingA = await readRun(page, formRun.id);
  const storedA = await storedExecution(formRun.id);
  expect(storedA).toMatchObject({
    graph_version: 'agent-v2',
    execution_mode: 'standard',
    form_updates: 1,
  });
  const storedB = await storedExecution(followUp.id);
  expect(storedB).toMatchObject({
    graph_version: 'agent-v2',
    execution_mode: 'read_only',
    form_updates: 0,
  });

  const allow = await request.post(`${provider}/_e2e/allow-retrieval`);
  expect(allow.ok()).toBe(true);
  const answerRetry = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/runs/${followUp.id}/retry-question`,
  );
  await retryAnswer.click();
  expect((await answerRetry).status()).toBe(202);
  const history = page.getByRole('list', { name: '消息历史' });
  await expect(
    history.locator('.message-assistant > p').filter({ hasText: depositClause }),
  ).toHaveCount(1, { timeout: 15_000 });
  await expect(history.getByText(mixedMessage, { exact: true })).toHaveCount(1);
  await expect(retryAnswer).toHaveCount(0);

  const completed = await readRun(page, followUp.id);
  expect(completed).toMatchObject({ id: followUp.id, status: 'completed' });
  expect(Date.parse(completed.responseDeadlineAt!)).toBeGreaterThan(
    Date.parse(followUp.responseDeadlineAt!),
  );
  expect(completed.lastEventSequence).toBeGreaterThan(followUp.lastEventSequence);
  expect(await readDraft(page, formRun.id)).toEqual(updated);
  expect(await readRun(page, formRun.id)).toEqual(waitingA);
  expect(await storedExecution(formRun.id)).toEqual(storedA);
  const retriedB = await storedExecution(followUp.id);
  expect(retriedB).toEqual({ ...storedB, checkpoint_id: expect.any(String) });
  expect(retriedB.checkpoint_id).not.toBe(storedB.checkpoint_id);
  expect(await listRuns(page, conversationId)).toHaveLength(2);
  const storedHistory = await page.request.get(messagesPath);
  expect(storedHistory.status()).toBe(200);
  const { data: messages } = messageListResponseSchema.parse(await storedHistory.json());
  expect(
    messages.filter((message) => message.clientMessageId === originalRequest?.clientMessageId),
  ).toHaveLength(1);
  expect(
    messages.filter(
      (message) =>
        message.role === 'assistant' &&
        message.runId === followUp.id &&
        message.content.includes(depositClause) &&
        message.sources.some((source) => source.excerpt === depositClause),
    ),
  ).toHaveLength(1);
  expect(
    messages.filter((message) => message.runId === followUp.id && message.role === 'assistant'),
  ).toHaveLength(1);

  await composer.fill('请推荐北京的书画拍场');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(history.locator(`a[href="/sessions/${sessionId}"]`).first()).toBeVisible({
    timeout: 15_000,
  });
  const afterAsk = await listRuns(page, conversationId);
  expect(afterAsk).toHaveLength(3);
  const standalone = afterAsk.find((r) => r.id !== formRun.id && r.id !== followUp.id)!;
  expect(standalone).toMatchObject({ status: 'completed', formDraftId: null });
  expect(await storedExecution(standalone.id)).toMatchObject({
    graph_version: 'agent-v2',
    execution_mode: 'read_only',
    form_updates: 0,
  });
  expect(await readDraft(page, formRun.id)).toEqual(updated);
  expect(await readRun(page, formRun.id)).toEqual(waitingA);

  const auctionSummary = draftCard.getByText('从目录选择拍场', { exact: true });
  const auctionSelect = draftCard.getByLabel('感兴趣的拍场');
  await expect(auctionSelect).toBeVisible();
  await auctionSummary.click();
  await expect(auctionSelect).toBeHidden();
  await auctionSummary.click();
  await auctionSelect.selectOption(sessionId);
  await expect
    .poll(async () => (await readDraft(page, formRun.id)).fields.auctionSessionId)
    .toBe(sessionId);
  await composer.fill(contactMessage);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect
    .poll(async () => (await readDraft(page, formRun.id)).fields.contact)
    .toBe('visitor@example.test');
  const confirm = draftCard.getByRole('button', { name: '确认提交当前草稿' });
  await expect(confirm).toBeDisabled();
  await draftCard.getByRole('button', { name: '同意使用此联系方式联系我' }).click();
  await expect(confirm).toBeEnabled();

  const resumePath = `/api/runs/${formRun.id}/resume`;
  const confirmRequest = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === resumePath,
  );
  await confirm.click();
  const confirmation = await confirmRequest;
  expect(confirmation.status()).toBe(202);
  const submittedRequest = resumeFormSchema.parse(confirmation.request().postDataJSON());
  expect(submittedRequest.action).toBe('confirm');
  await expect(draftCard.getByText('演示预约已保存', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  const submitted = await readDraft(page, formRun.id);
  expect(submitted).toMatchObject({
    status: 'submitted',
    confirmedVersion: submittedRequest.expectedVersion,
    fields: {
      name: '演示访客',
      contact: 'visitor@example.test',
      auctionSessionId: sessionId,
      consent: true,
    },
    receipt: { reference: expect.stringMatching(/^DEMO-/) },
  });

  const confirmAgain = await page.request.post(resumePath, {
    headers: { Origin: new URL(page.url()).origin },
    data: submittedRequest,
  });
  expect(confirmAgain.status()).toBe(200);
  expect(resumeRunResponseSchema.parse(await confirmAgain.json()).duplicate).toBe(true);
  expect((await readDraft(page, formRun.id)).receipt).toEqual(submitted.receipt);
});

test('explains rejected contact while processing the independent question', async ({ page }) => {
  test.skip(
    !process.env.GARD_E2E_DATABASE_URL,
    'Requires the isolated PostgreSQL test environment',
  );
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  const composer = page.getByRole('textbox', { name: '聊天消息' });
  const send = page.getByRole('button', { name: '发送消息', exact: true });
  await composer.fill(initialMessage);
  await send.click();
  await expect(page.getByRole('region', { name: '参拍咨询预约' })).toBeVisible();
  const [formRun] = await listRuns(page, conversationId);
  const before = await readDraft(page, formRun!.id);

  await composer.fill(rejectedMixedMessage);
  await send.click();
  const history = page.getByRole('list', { name: '消息历史' });
  await expect(history.getByText(/本次预约补充未保存。请输入有效的手机号或邮箱/)).toHaveCount(1);
  await expect
    .poll(async () => {
      const runs = await listRuns(page, conversationId);
      return runs.find((run) => run.id !== formRun!.id)?.status;
    })
    .toBe('completed');
  expect(await listRuns(page, conversationId)).toHaveLength(2);
  expect(await readDraft(page, formRun!.id)).toEqual(before);
});

test('requires an explicit second action to cancel an open consultation draft', async ({
  page,
}) => {
  test.skip(
    !process.env.GARD_E2E_DATABASE_URL,
    'Requires the isolated PostgreSQL test environment',
  );

  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
  const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.getByRole('textbox', { name: '聊天消息' }).fill(initialMessage);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();

  const draftCard = page.getByRole('region', { name: '参拍咨询预约' });
  const cancel = draftCard.getByRole('button', { name: '取消这份草稿', exact: true });
  const keep = draftCard.getByRole('button', { name: '保留草稿', exact: true });
  const confirmCancellation = draftCard.getByRole('button', { name: '确认取消草稿', exact: true });
  await expect(cancel).toBeEnabled();
  const [formRun] = await listRuns(page, conversationId);
  const before = await readDraft(page, formRun!.id);

  await cancel.click();
  await expect(keep).toBeFocused();
  expect(await readDraft(page, formRun!.id)).toEqual(before);
  await keep.press('Escape');
  await expect(cancel).toBeFocused();
  await expect(confirmCancellation).toHaveCount(0);

  await cancel.click();
  await keep.click();
  await expect(cancel).toBeFocused();
  expect(await readDraft(page, formRun!.id)).toEqual(before);

  await cancel.click();
  await confirmCancellation.click();
  await expect(draftCard.getByText('这份草稿已取消。', { exact: true })).toBeVisible();
  expect((await readDraft(page, formRun!.id)).status).toBe('cancelled');
});
