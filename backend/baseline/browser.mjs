import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { runEventSchema, conversationEventSchema } from '../../packages/contracts/dist/index.js';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ baseURL: 'http://127.0.0.1:5174' });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.name));
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  const message = page.getByRole('textbox', { name: '聊天消息' });
  const history = page.getByRole('list', { name: '消息历史' });
  const question = '图录2608《有余图》画了几条鱼？';
  await message.fill(question);
  const accepted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/messages'),
  );
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const response = await accepted;
  assert.equal(response.status(), 202);
  const payload = await response.json();
  const run = payload.runId;
  const conversation = response.url().split('/').at(-2);
  assert.ok(run);
  await history
    .getByText(/绘游鱼四尾/)
    .first()
    .waitFor({ timeout: 20000 });
  await page.reload();
  await history
    .getByText(/绘游鱼四尾/)
    .first()
    .waitFor();
  for (const [path, schema] of [
    ['runs/' + run, runEventSchema],
    ['conversations/' + conversation, conversationEventSchema],
  ]) {
    const events = await page.evaluate(async (path) => {
      async function read(after) {
        const controller = new AbortController();
        const res = await fetch('/api/' + path + '/events?after=' + after, {
          signal: controller.signal,
        });
        if (!res.ok) throw Error('SSE ' + res.status);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buf += chunk.value;
            if (buf.includes('run.completed')) break;
          }
        } finally {
          clearTimeout(timeout);
          controller.abort();
        }
        return buf
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => JSON.parse(l.slice(5)));
      }
      return { all: await read(0), resumed: await read(1) };
    }, path);
    events.all.forEach((e) => schema.parse(e));
    assert.ok(events.all.length > 2);
    assert.deepEqual(events.resumed, events.all.slice(1));
    console.log(path.split('/')[0], events.all.length, events.resumed.length);
  }
  assert.deepEqual(errors, []);
  console.log('Vue + Python + ES: 2608, reload, run and conversation SSE OK');
} finally {
  await browser.close();
}
