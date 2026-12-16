import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chromium } from '@playwright/test';
import { runEventSchema, conversationEventSchema } from '../../packages/contracts/dist/index.js';

const daily = process.argv[2] === '--daily';
const url = daily ? 'http://127.0.0.1:5173' : 'http://127.0.0.1:5174';
const visitor = daily ? 'gard_daily_visitor' : 'gard_python_visitor';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ baseURL: url });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.name));
  await page.goto('/chat');
  await page.getByRole('button', { name: '开始咨询' }).click();
  const message = page.getByRole('textbox', { name: '聊天消息' });
  const history = page.getByRole('list', { name: '消息历史' });
  const question = '图录2608《有余图》画了几条鱼？';
  await message.fill(question);
  assert.ok((await page.context().cookies(url)).some((c) => c.name === visitor));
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
  // Simulate a stale Python visitor on an old deep link, keeping the Node cookie intact.
  if (daily) {
    const posted = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/messages'),
    );
    await message.fill('提货需要什么材料？');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const sent = await posted;
    assert.equal(sent.status(), 202);
    const rule = (await sent.json()).runId;
    await page.waitForFunction(
      async ({ conversation, rule }) => {
        const response = await fetch('/api/conversations/' + conversation + '/messages');
        const body = await response.json();
        return body.data.some(
          (m) =>
            m.role === 'assistant' &&
            m.runId === rule &&
            m.sources?.some(
              (s) => s.version && s.documentId && /证件|身份证|提货单|凭证/.test(s.excerpt),
            ),
        );
      },
      { conversation, rule },
      { polling: 300, timeout: 22000 },
    );
    console.log('Versioned pickup evidence OK');
    console.log('Synthetic trace', createHash('sha256').update(rule).digest('hex').slice(0, 32));
  }
  await page.context().addCookies([
    { name: visitor, value: 'x'.repeat(43), url },
    { name: 'gard_visitor', value: 'node-fixture', url },
  ]);
  await page.goto('/chat/' + conversation);
  await page.getByRole('button', { name: '开始咨询' }).click();
  await page.waitForURL(
    (u) => /^\/chat\/[a-f0-9-]{36}$/.test(u.pathname) && !u.pathname.endsWith(conversation),
  );
  await message.waitFor();
  assert.equal(await history.getByText(/绘游鱼四尾/).count(), 0);
  const old = await page.evaluate(
    async (id) => (await fetch('/api/conversations/' + id)).status,
    conversation,
  );
  assert.equal(old, 404);
  const cookies = await page.context().cookies(url);
  assert.equal(cookies.find((c) => c.name === 'gard_visitor')?.value, 'node-fixture');
  assert.deepEqual(errors, []);
  console.log('Vue + Python + ES: 2608, reload, both SSE cursors and stale visitor recovery OK');
} finally {
  await browser.close();
}
