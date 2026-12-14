// This subprocess is started only by the isolated PostgreSQL dispatch test.
// A separate process will recreate the app and worker with no shared memory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { isolatedDatabase } from './isolated-database.mjs';
import { buildApp } from '../../../apps/api/dist/app.js';
import { createWorkflowWorker } from '../../../apps/api/dist/agent/worker.js';
import { createWorkflowRepository } from '../../../apps/api/dist/repositories/workflow-repository.js';

assert(process.send);
assert.equal(
  isolatedDatabase(process.env.DATABASE_URL),
  isolatedDatabase(process.env.GARD_E2E_DATABASE_URL),
);
const [message] = await once(process, 'message');
const { sessions, previous } = message;
const args = {
  q: null,
  city: null,
  category: null,
  status: null,
  dateFrom: null,
  dateTo: null,
  recommend: false,
};
const app = buildApp('silent');
const repo = createWorkflowRepository();
const worker = createWorkflowWorker(
  repo,
  {
    async execute(_, options) {
      assert(!previous, 'recovery cannot replan the original request');
      await options.dispatchTasks([
        {
          taskId: 'A',
          type: 'auction',
          schemaVersion: 2,
          dependsOn: [],
          question: '专场详情',
          arguments: { ...args, intent: 'session_detail' },
        },
        {
          taskId: 'B',
          type: 'knowledge',
          schemaVersion: 2,
          dependsOn: [],
          question: '独立流程',
          arguments: args,
        },
      ]);
    },
    async executeTask(task) {
      const base = { taskId: task.taskId, sources: [], schemaVersion: 2 };
      if (task.type === 'knowledge') {
        assert(!previous, 'a successful sibling must never be executed again');
        return {
          ...base,
          answer: '保留的独立结果',
          outcome: 'insufficient_evidence',
          data: { kind: 'policy', coverage: [] },
        };
      }
      if (previous) {
        assert.equal(task.selectedSession, sessions[1].sessionId);
        return {
          ...base,
          answer: '重启后核对第二场',
          outcome: 'answered',
          data: { kind: 'session_list', mode: 'detail', total: 1, sessions: [sessions[1]] },
        };
      }
      return {
        ...base,
        answer: '请点选',
        outcome: 'need_clarification',
        data: { kind: 'session_list', mode: 'list', ambiguous: true, total: 2, sessions },
      };
    },
  },
  { concurrency: 2, pollMs: 30 },
);
const headers = { origin: process.env.WEB_ORIGIN };
const send = async (url, payload, status = 200) => {
  const r = await app.inject({
    method: payload ? 'POST' : 'GET',
    url,
    headers,
    ...(payload && { payload }),
  });
  assert.equal(r.statusCode, status, url);
  return r;
};
let id, runId;
if (!previous) {
  const session = await send('/api/visitor-session', {}, 201);
  headers.cookie = session.headers['set-cookie'].split(';')[0];
  id = (
    await send(
      '/api/conversations',
      { clientConversationId: randomUUID(), title: '测试进程恢复' },
      201,
    )
  ).json().data.id;
  runId = (
    await send(
      '/api/conversations/' + id + '/messages',
      { clientMessageId: randomUUID(), content: '请查专场详情，另查独立流程' },
      202,
    )
  ).json().runId;
} else {
  id = previous.id;
  runId = previous.runId;
  headers.cookie = previous.cookie;
}
const url = '/api/conversations/' + id + '/clarifications';
if (previous) {
  const [choice] = (await send(url)).json().data;
  assert.equal(choice.version, previous.request.version);
  await send(url, previous.request, 202);
  await send(url, previous.request, 409);
}
worker.start();
for (let i = 0; ; i++) {
  const { status } = (await send('/api/runs/' + runId)).json().data;
  if (status === (previous ? 'completed' : 'waiting_input')) break;
  assert(i < 100 && status !== 'failed', 'unexpected run status ' + status);
  await wait(60);
}
if (previous) {
  assert.deepEqual((await send(url)).json().data, []);
  process.send({ runId });
} else {
  const [choice] = (await send(url)).json().data;
  process.send({
    id,
    runId,
    cookie: headers.cookie,
    request: {
      runId,
      taskId: choice.taskId,
      version: choice.version,
      choiceId: choice.choices[1].id,
    },
  });
}
// Parent terminates this process without a graceful shutdown.
