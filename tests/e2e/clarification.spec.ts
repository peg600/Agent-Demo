import { expect, test, type Page } from '@playwright/test';
import {
  clarificationChoiceRequestSchema,
  clarificationListResponseSchema,
  formDraftResponseSchema,
  sendMessageResponseSchema,
} from '../../packages/contracts/dist/index.js';

const question = '请查秋季雅集的专场详情';
const appointment = '我想预约参拍咨询';
const combined = '预约参拍咨询，也请查秋季雅集的专场详情';
const separateQuestion = '请推荐北京的书画拍场';

async function send(page: Page, prompt: string) {
  await page.getByRole('textbox', { name: '聊天消息' }).fill(prompt);
  const submitted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/messages'),
  );
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const response = await submitted;
  expect(response.status()).toBe(202);
  const { runId } = sendMessageResponseSchema.parse(await response.json());
  expect(runId).not.toBeNull();
  return runId!;
}

for (const sameRun of [false, true]) {
  test(
    sameRun
      ? 'resumes only the ambiguous lookup alongside a paused consultation in the same run'
      : 'revises an earlier query after another question without changing the pending appointment',
    async ({ page }) => {
      test.skip(!process.env.GARD_E2E_DATABASE_URL, 'Requires isolated PostgreSQL');
      await page.goto('/chat');
      await page.getByRole('button', { name: '开始咨询' }).click();
      await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/i);
      const conversation = new URL(page.url()).pathname.replace('/chat/', '/api/conversations/');
      const path = conversation + '/clarifications';
      const history = page.getByRole('list', { name: '消息历史' });
      const form = page.getByRole('region', { name: '参拍咨询预约' });
      const panel = history.getByRole('region', { name: '选择查询对象' });
      const jade = panel.getByRole('button', { name: /玉色流光/ });
      const formId = await send(page, sameRun ? combined : appointment);
      await expect(form).toBeVisible();
      const readForm = async () => {
        const response = await page.request.get(`/api/runs/${formId}/form`);
        return formDraftResponseSchema.parse(await response.json()).data;
      };
      if (!sameRun) {
        await form.getByLabel('感兴趣的拍场').selectOption('demo-session-autumn-ink');
        await expect
          .poll(async () => (await readForm()).fields.auctionSessionId)
          .toBe('demo-session-autumn-ink');
      }
      const runId = sameRun ? formId : await send(page, question);
      await expect(jade).toBeEnabled();
      await expect(panel).toContainText('预约草稿保持不变');
      const original = await readForm();
      const [target] = clarificationListResponseSchema.parse(
        await (await page.request.get(path)).json(),
      ).data;
      expect(target?.runId).toBe(runId);
      const choiceId = target!.choices.find((c) => c.label.includes('玉色流光'))!.id;
      if (!sameRun) {
        await send(page, separateQuestion);
        await expect(history.locator('.message-assistant').last()).toContainText('墨韵清赏');
        await expect(history.locator('.message-assistant').last().getByRole('region')).toHaveCount(
          0,
        );
      }
      await page.reload();
      await expect(jade).toBeEnabled();
      await expect(form).toBeVisible();
      const composer = page.getByRole('textbox', { name: '聊天消息' });
      if (sameRun) {
        await composer.fill('第二场');
        await page.getByRole('button', { name: '发送消息', exact: true }).click();
        await expect(page.getByRole('alert')).toContainText('请在对应问题下点击选项');
        await expect(jade).toBeEnabled();
        expect(await readForm()).toEqual(original);
      }
      await composer.fill('稍后继续填写预约');
      const writes: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
      });
      const submitted = page.waitForResponse(
        (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === path,
      );
      await jade.click();
      const response = await submitted;
      expect(response.status()).toBe(202);
      expect(clarificationChoiceRequestSchema.parse(response.request().postDataJSON())).toEqual({
        runId,
        taskId: target!.taskId,
        version: target!.version,
        choiceId,
      });
      await expect(panel).toHaveCount(0);
      await expect(history).toContainText('收录拍品 64 件');
      await expect(composer).toHaveValue('稍后继续填写预约');
      expect(writes).toEqual([path]);
      expect(await readForm()).toEqual(original);
      await page.reload();
      await expect(history).toContainText('收录拍品 64 件');
      await expect(panel).toHaveCount(0);
      await expect(form.getByRole('button', { name: '取消这份草稿' })).toBeEnabled();
      if (sameRun) {
        await form.getByLabel('感兴趣的拍场').selectOption('demo-session-autumn-ink');
        await expect
          .poll(async () => (await readForm()).fields.auctionSessionId)
          .toBe('demo-session-autumn-ink');
      }
    },
  );
}
