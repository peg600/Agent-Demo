import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import {
  formDraftResponseSchema,
  workflowRunsResponseSchema,
} from '../../packages/contracts/dist/index.js';
import { isolatedDatabase } from './support/isolated-database.mjs';

const { Client } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg');

test('preserves a mixed resume through exhausted leases and replays its original checkpoint', async ({
  page,
}) => {
  test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
  test.setTimeout(60_000);
  const db = new Client({ connectionString: isolatedDatabase(process.env.GARD_E2E_DATABASE_URL) });
  await db.connect();
  try {
    await page.goto('/chat');
    await page.getByRole('button', { name: '开始咨询' }).click();
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
    const conversationId = new URL(page.url()).pathname.split('/').at(-1)!;
    const ask = async (text: string) => {
      await page.getByRole('textbox', { name: '聊天消息' }).fill(text);
      await page.getByRole('button', { name: '发送消息', exact: true }).click();
    };
    const runs = async () =>
      workflowRunsResponseSchema.parse(
        await (await page.request.get(`/api/conversations/${conversationId}/runs`)).json(),
      ).data;
    await ask('我想预约参拍咨询');
    await expect(page.getByRole('region', { name: '参拍咨询预约' })).toBeVisible();
    const [form] = await runs();
    expect(form?.status).toBe('waiting_input');
    const draft = async () =>
      formDraftResponseSchema.parse(
        await (await page.request.get(`/api/runs/${form!.id}/form`)).json(),
      ).data;
    const before = await draft();
    // Pause this run before native resume. Expire only its accepted command's lease
    // to exercise the same claim boundary as three crashed worker processes.
    const {
      rows: [task],
    } = await db.query(
      "SELECT checkpoint_id,task_id FROM app.workflow_tasks WHERE run_id=$1 AND plan->>'type'='consultation'",
      [form!.id],
    );
    expect(task).toBeDefined();
    const lock = `gard:qa-v1:${task.checkpoint_id}`;
    await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lock]);
    const accepted = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === `/api/conversations/${conversationId}/messages`,
    );
    await ask('我叫演示访客。保证金什么时候退？');
    expect((await accepted).status()).toBe(202);
    await expect
      .poll(
        async () =>
          (
            await db.query('SELECT status FROM app.workflow_tasks WHERE run_id=$1 AND task_id=$2', [
              form!.id,
              task.task_id,
            ])
          ).rows[0].status,
      )
      .toBe('running');
    const expired = await db.query(
      `UPDATE app.workflow_tasks SET attempts=3, lease_until=CURRENT_TIMESTAMP
       WHERE run_id=$1 AND task_id=$2 AND status='running'`,
      [form!.id, task.task_id],
    );
    expect(expired.rowCount).toBe(1);
    await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lock]);
    const retry = page.getByRole('button', { name: '重试原预约操作' });
    await expect(retry).toBeVisible({ timeout: 15_000 });
    expect(await draft()).toMatchObject({ id: before.id, status: 'collecting' });
    // The failed form releases the active slot but retains ownership of the open draft.
    await ask('我想预约参拍咨询');
    await expect
      .poll(async () => (await runs()).find((r) => r.id !== form!.id)?.errorCode)
      .toBe('FORM_ALREADY_OPEN');
    expect((await draft()).id).toBe(before.id);
    await retry.click();
    await expect.poll(async () => (await draft()).fields.name).toBe('演示访客');
    await expect
      .poll(async () => (await runs()).find((r) => r.id === form!.id)?.status)
      .toBe('waiting_input');
    const after = await draft();
    expect(after).toMatchObject({ id: before.id, version: before.version + 1 });
    const outcome = await db.query(
      `SELECT count(*)::int AS children FROM app.workflow_runs r JOIN app.messages m ON m.id = r.user_message_id
       WHERE m.run_id = $1 AND m.conversation_id = $2 AND m.chat_follow_up IS NOT NULL`,
      [form!.id, conversationId],
    );
    expect(outcome.rows[0].children).toBe(1);
  } finally {
    await db.end();
  }
});
