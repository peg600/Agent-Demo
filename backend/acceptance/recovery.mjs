// Only 5174 and the two named local Python services. No browser profile or daily queue.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chromium, expect } from '@playwright/test';
import {
  clarificationListResponseSchema,
  formDraftResponseSchema,
  resumeFormSchema,
} from '../../packages/contracts/dist/index.js';
const origin = 'http://127.0.0.1:5174';
const wait = expect.configure({ timeout: 20000 });
const browser = await chromium.launch({ headless: true });
let stage = 'start';
const failures = [];
try {
  const page = await browser.newPage({ baseURL: origin });
  page.setDefaultTimeout(22000);
  page.on('response', (r) => {
    if (r.status() >= 400)
      failures.push([
        r.request().method(),
        new URL(r.url()).pathname.split('/').at(-1),
        r.status(),
      ]);
  });
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  const form = page.getByRole('region', { name: '参拍咨询预约' });
  const history = page.getByRole('list', { name: '消息历史' });
  const panel = history.getByRole('region', { name: '选择查询对象' });
  const post = async (text) => {
    await page.getByRole('textbox', { name: '聊天消息' }).fill(text);
    const pending = page.waitForResponse(
      (r) => r.url().endsWith('/messages') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const res = await pending;
    assert.equal(res.status(), 202);
    return (await res.json()).runId;
  };
  stage = 'open';
  const rid = await post('我想预约参拍咨询');
  await wait(form).toBeVisible();
  const draft = async () =>
    formDraftResponseSchema.parse(
      await (await page.request.get('/api/runs/' + rid + '/form')).json(),
    ).data;
  const path =
    new URL(page.url()).pathname.replace('/chat/', '/api/conversations/') + '/clarifications';
  const select = form.getByLabel('感兴趣的拍场');
  const sid = 'gd-2026-cn006-008-024';
  stage = 'select';
  await select.selectOption(sid);
  await wait.poll(async () => (await draft()).fields.auctionSessionId).toBe(sid);
  const before = await draft();
  stage = 'ambiguous';
  await post('请查“大观”专场详情');
  await wait(panel).toBeVisible();
  const choices = clarificationListResponseSchema.parse(
    await (await page.request.get(path)).json(),
  ).data;
  assert.equal(choices.length, 1);
  const which = choices[0].choices.find((c) => c.label.includes('古代'));
  assert.ok(which);
  stage = 'restart';
  if (process.argv.includes('--restart')) {
    execFileSync(
      'docker',
      ['restart', 'gard-python-app-worker-1', 'gard-python-app-worker-2', 'gard-python-app-api-1'],
      { windowsHide: true, timeout: 80000 },
    );
    await expect
      .poll(
        async () => {
          try {
            return (await fetch('http://127.0.0.1:3002/health/ready')).status;
          } catch {
            return 0;
          }
        },
        { timeout: 40000 },
      )
      .toBe(200);
  }
  await page.reload();
  await wait(form).toBeVisible();
  await wait(panel).toBeVisible();
  stage = 'choose';
  const ready = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === 'POST',
  );
  await panel.getByRole('button', { name: /古代/ }).click();
  const chosen = await ready;
  assert.equal(chosen.status(), 202);
  await wait(panel).toHaveCount(0);
  const replay = async (p, r) =>
    page.request.post(p, { headers: { Origin: origin }, data: r.request().postDataJSON() });
  const stale = await replay(path, chosen);
  assert.ok([404, 409].includes(stale.status()), String(stale.status()));
  assert.deepEqual(await draft(), before);
  stage = 'fill';
  await post('我叫演示访客。联系方式是 visitor@example.test。咨询内容是如何参加本地演示拍卖？');
  await wait.poll(async () => (await draft()).fields.contact).toBe('visitor@example.test');
  const confirm = form.getByRole('button', { name: '确认提交当前草稿' });
  await wait(confirm).toBeDisabled();
  stage = 'consent';
  await form.getByRole('button', { name: '同意使用此联系方式联系我' }).click();
  await wait(confirm).toBeEnabled();
  const submit = '/api/runs/' + rid + '/resume';
  const confirmation = page.waitForResponse(
    (r) => r.url().endsWith(submit) && r.request().method() === 'POST',
  );
  stage = 'confirm';
  await confirm.click();
  const response = await confirmation;
  assert.equal(response.status(), 202);
  assert.equal(resumeFormSchema.parse(response.request().postDataJSON()).action, 'confirm');
  await wait(form.getByText('演示预约已保存', { exact: true })).toBeVisible();
  const receipt = (await draft()).receipt;
  assert.ok(receipt);
  stage = 'replay';
  const again = await replay(submit, response);
  assert.equal(again.status(), 200);
  assert.equal((await again.json()).duplicate, true);
  await page.reload();
  await wait(form.getByText('演示预约已保存', { exact: true })).toBeVisible();
  assert.deepEqual((await draft()).receipt, receipt);
  console.log(
    JSON.stringify({
      restart: process.argv.includes('--restart'),
      choices: choices[0].choices.length,
      stale: stale.status(),
      draftUnchanged: true,
      confirm: response.status(),
      duplicate: again.status(),
      sameReceipt: true,
    }),
  );
} catch (err) {
  console.error({
    stage,
    failures,
    name: err.name,
    location: err.stack?.split('\n').find((l) => l.includes('recovery.mjs:')),
  });
  process.exitCode = 1;
} finally {
  await browser.close();
}
