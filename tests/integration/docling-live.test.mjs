import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, unlink, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { withLiveAgent, ask } from './live-agent.mjs';

const enabled = process.env.GARD_LIVE_DOCLING === '1';
async function fixtures() {
  const input = await readFile(new URL('./docling-fixtures.py', import.meta.url));
  const context = execFileSync(
    'docker',
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
    { windowsHide: true, encoding: 'utf8' },
  ).trim();
  if (process.env.DOCKER_HOST || !/^(npipe|unix):\/\//.test(context))
    throw Error('Use local Docker');
  const output = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--tmpfs',
      '/tmp:size=64m',
      '--memory=1g',
      '--cpus=2',
      '-i',
      'gard-docling:031',
      'python',
      '-',
    ],
    { input, encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  return JSON.parse(output);
}

test(
  'Docling PDF and Word to isolated RAGFlow, scoped retrieval and withdrawal',
  { skip: !enabled },
  async (t) => {
    const { inspectDocling, withTestDataset } =
      await import('../../apps/ingestion/dist/ragflow-stage.js');
    const { createKnowledgeRetriever } = await import('../../apps/api/dist/adapters/ragflow.js');
    const [pdf, word, blank] = await fixtures();
    assert.deepEqual(
      pdf.blocks.map((b) => b.location),
      ['page:1', 'page:2'],
    );
    assert.ok(pdf.blocks[0].text.includes('12345元'));
    assert.ok(
      word.blocks.some(
        (b) =>
          b.location.startsWith('#/tables/') &&
          b.text.includes('办理事项') &&
          b.text.includes('提货单'),
      ),
    );
    assert.equal(inspectDocling(blank).quality.issues[0].code, 'empty');
    const signal = AbortSignal.timeout(120000);
    const folder = await mkdtemp(join(tmpdir(), 'gard-docling-'));
    const file = join(folder, 'sources.json');
    t.after(async () => {
      await unlink(file).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      await rmdir(folder);
    });
    await withTestDataset(async (sink) => {
      await assert.rejects(sink.stage(blank), /review/);
      const staged = [await sink.stage(pdf), await sink.stage(word)];
      const sources = staged.map(({ datasetId, documentId, digest }, i) => ({
        datasetId,
        documentId,
        title: '联调演示 ' + (i ? '中国古代书画' : '中国当代书画') + '专场保证金',
        version: digest,
        scope: {
          kind: 'session',
          eventId: 'gd-2026-cn006',
          sessionId: 'gd-2026-cn006-008-0' + (i ? '30' : '31'),
        },
        effectiveAt: new Date(Date.now() - 60000).toISOString(),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        approved: false,
        url: null,
      }));
      const env = {
        ...process.env,
        RAGFLOW_DATASET_IDS: staged[0].datasetId,
        KNOWLEDGE_SOURCES_PATH: file,
      };
      const save = () => writeFile(file, JSON.stringify({ sources }));
      const retriever = createKnowledgeRetriever(env);
      const query = (i) =>
        retriever.retrieve(sources[i].title + '是多少？', signal, sources[i].scope);
      await save();
      assert.deepEqual(await query(0), []);
      for (const s of sources) s.approved = true;
      await save();
      assert.deepEqual(await retriever.retrieve('保证金是多少', signal), []);
      const citations = [];
      for (const [i, amount] of ['12345', '67890'].entries()) {
        let chunks = [];
        for (let retry = 0; retry < 6; retry++) {
          chunks = await query(i);
          if (chunks.some((c) => c.text.includes(amount))) break;
          await wait(500, undefined, { signal });
        }
        assert.ok(chunks.length > 0 && chunks.every((c) => c.documentId === sources[i].documentId));
        const cited = chunks.find((c) => c.text.includes(amount));
        assert.ok(cited, 'Expected scoped amount in retrieved chunks');
        assert.equal(
          staged[i].locations.find((l) => l.chunkId === cited.id)?.location,
          i ? '#/texts/1' : 'page:1',
        );
        citations.push(cited);
      }
      t.diagnostic(
        '2 PDF pages, DOCX paragraph and table verified; blank page held; 2 of 2 exact scope and citation matches',
      );
      if (process.env.GARD_LIVE_AGENT === '1') {
        // Only this isolated process sees the ephemeral source list.
        const before = {
          RAGFLOW_DATASET_IDS: process.env.RAGFLOW_DATASET_IDS,
          KNOWLEDGE_SOURCES_PATH: process.env.KNOWLEDGE_SOURCES_PATH,
        };
        process.env.RAGFLOW_DATASET_IDS = env.RAGFLOW_DATASET_IDS;
        process.env.KNOWLEDGE_SOURCES_PATH = file;
        try {
          await withLiveAgent(async (app, db) => {
            const { tasks, message } = await ask(
              app,
              db,
              '中国嘉德2026年秋季拍卖会的“中国当代书画”专场，竞买保证金是多少？',
            );
            const policy = tasks.find((t) => t.plan.type === 'knowledge');
            assert.equal(
              policy?.result?.data?.coverage[0]?.scope.sessionId,
              sources[0].scope.sessionId,
            );
            assert.ok(policy.result.sources.some((s) => s.id === citations[0].id));
            assert.ok(message.content.includes('12345') && !message.content.includes('67890'));
          });
        } finally {
          for (const [key, value] of Object.entries(before))
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
      }
      sources[0].approved = false;
      await save();
      assert.equal(await retriever.current([citations[0]], signal, sources[0].scope), false);
      assert.deepEqual(await query(0), []);
      assert.equal(await retriever.current([citations[1]], signal, sources[1].scope), true);
    }, signal);
  },
);
