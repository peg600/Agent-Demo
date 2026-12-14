import test from 'node:test';
import assert from 'node:assert/strict';
import catalogue from '../../apps/api/src/db/seeds/guardian-autumn-2026.json' with { type: 'json' };
import { withLiveAgent, ask } from './live-agent.mjs';
const enabled = process.env.GARD_LIVE_AGENT === '1';

test(
  'real supervisor, catalogue, policy and persistence on isolated PostgreSQL',
  { skip: !enabled },
  async () => {
    await withLiveAgent(async (app, db) => {
      const { tasks, message } = await ask(
        app,
        db,
        '请列出中国嘉德2026年秋季拍卖会北京的书画专场。另外，一般委托他人代领拍品要准备什么材料？',
      );
      const auction = tasks.find((t) => t.plan.type === 'auction');
      const policy = tasks.find((t) => t.plan.type === 'knowledge');
      const expected = catalogue.filter((s) => s.category === 'painting');
      assert.equal(expected.length, 5);
      assert.equal(auction?.result?.data?.total, expected.length);
      assert.deepEqual(
        auction.result.data.sessions.map((s) => s.sessionId).sort(),
        expected.map((s) => s.id).sort(),
      );
      assert.ok(expected.every((s) => message.content.includes(s.title)));
      assert.equal(policy?.plan.dependsOn.length, 0);
      assert.ok(
        policy?.result?.sources.some(
          (s) => s.excerpt.includes('提货授权书') && s.excerpt.includes('代理人证件'),
        ),
      );
      assert.ok(message.content.includes('提货授权书') && message.content.includes('代理人证件'));
    });
  },
);
