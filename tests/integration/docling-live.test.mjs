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
      'gard-docling:035',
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
    assert.ok(word.blocks[0].chapter);
    assert.equal(word.blocks[0].chapter, word.blocks[1].chapter);
    const { byStructure } = await import('../../apps/ingestion/dist/document-agent.js');
    const structured = byStructure(word.blocks);
    assert.equal(structured[0].chapter, structured[1].chapter);
    assert.match(structured[0].text, /联调演示/u);
    assert.doesNotMatch(structured[1].text, /联调演示/u);
    if (process.env.GARD_LIVE_INGESTION_AGENT === '1') {
      const { prepareDocument } = await import('../../apps/ingestion/dist/document-agent.js');
      const { ingestionModel } = await import('../../apps/ingestion/dist/model.js');
      const operations = [];
      const model = ingestionModel(process.env);
      const prepared = await prepareDocument(
        {
          claim: { jobId: 'isolated', itemId: 'mixed-word' },
          deadline: Date.now() + 55000,
          signal: AbortSignal.timeout(55000),
          journal: {
            model,
            async perform(_, name, __, schema, run) {
              operations.push(name);
              return schema.parse(await run());
            },
            async note(name) {
              operations.push(name);
            },
          },
        },
        inspectDocling(word),
        async () => {
          throw Error('Do not OCR a Word table');
        },
        {
          template: 'mixed',
          scope: { kind: 'session', sessionId: 'gd-2026-cn006-008-029', eventId: 'gd-2026-cn006' },
        },
      );
      t.diagnostic('mixed DOCX ' + JSON.stringify(operations));
      assert.ok(operations.includes('use_tables'));
      assert.equal(prepared.quality.issues.length, 0);
      assert.ok(
        prepared.blocks.some((b) => b.text.includes('办理事项') && b.text.includes('提货单')),
      );
    }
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

// Historical source. Never add this test manifest to the daily source registry.
test(
  'official contemporary catalogue page 9 supports only the scoped APP question',
  { skip: process.env.GARD_LIVE_CATALOGUE_TERMS !== '1' },
  async (t) => {
    const { chromium } = await import('@playwright/test');
    const { withTestDataset } = await import('../../apps/ingestion/dist/ragflow-stage.js');
    const { createKnowledgeRetriever } = await import('../../apps/api/dist/adapters/ragflow.js');
    const url = 'https://www.cguardian.com/images/GD-2026-CN006/pdfbooks/GD-2026-CN006-008-031.pdf';
    const browser = await chromium.launch({ headless: true });
    let bytes;
    try {
      const ctx = await browser.newContext();
      const response = await ctx.request.get(url, { maxRedirects: 0, timeout: 120000 });
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['content-type'], 'application/pdf');
      assert.ok(Number(response.headers()['content-length']) <= 40000000);
      bytes = await response.body();
    } finally {
      await browser.close();
    }
    const code = `
from docling_parse.pdf_parser import DoclingPdfParser
from hashlib import sha256
from io import BytesIO
import sys,json
b=sys.stdin.buffer.read(40000001)
assert b.startswith(b'%PDF-') and len(b)<=40000000
p=DoclingPdfParser(loglevel="fatal").load(path_or_stream=BytesIO(b))
try:
    assert p.number_of_pages()==161
    page=p.get_page(page_no=9)
    text=''.join(''.join(x.text.split()) for x in page.textline_cells)
    assert 'APP使用指南' in text
    start=text.index('本场拍卖会保证金')
    print(json.dumps(dict(digest=sha256(b).hexdigest(),quote=text[start:text.index('。',start)+1]),ensure_ascii=False))
finally: p.unload()
`;
    const endpoint = execFileSync(
      'docker',
      ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    assert.ok(!process.env.DOCKER_HOST && /^(npipe|unix):\/\//u.test(endpoint));
    const { digest, quote } = JSON.parse(
      execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '--network=none',
          '--read-only',
          '--tmpfs',
          '/tmp:size=64m',
          '--memory=1800m',
          '--cpus=2',
          '--cap-drop=ALL',
          '--pull=never',
          '-i',
          'gard-docling:031',
          'python',
          '-c',
          code,
        ],
        { input: bytes, encoding: 'utf8', windowsHide: true, timeout: 90000 },
      ),
    );
    assert.equal(quote, '本场拍卖会保证金5000元起，拍卖会的竞买额度比例为1：5。');
    const signal = AbortSignal.timeout(150000);
    const dir = await mkdtemp(join(tmpdir(), 'gard-scope-'));
    const file = join(dir, 'sources.json');
    const env = { ...process.env };
    try {
      await withTestDataset(async (sink) => {
        // The upload is a one-page extract. Its link and label point to physical PDF page 9.
        const c = await sink.stage({
          format: 'pdf',
          digest,
          blocks: [
            { location: 'page:1', text: '中国当代书画图录第9页 APP使用指南 3.保证金\n' + quote },
          ],
        });
        const scope = {
          kind: 'session',
          eventId: 'gd-2026-cn006',
          sessionId: 'gd-2026-cn006-008-031',
          channel: 'online',
        };
        const source = {
          datasetId: c.datasetId,
          documentId: c.documentId,
          version: digest,
          title: '2026秋拍中国当代书画图录 第9页 APP使用指南',
          scope,
          approved: true,
          url: url + '#page=9',
          effectiveAt: new Date(Date.now() - 60000).toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        };
        await writeFile(file, JSON.stringify({ sources: [source] }));
        process.env.KNOWLEDGE_SOURCES_PATH = file;
        process.env.RAGFLOW_DATASET_IDS = c.datasetId;
        const retriever = createKnowledgeRetriever(process.env);
        const query =
          '中国嘉德2026年秋季拍卖会的“中国当代书画”专场，图录 APP 使用指南中线上竞买保证金多少元起？';
        assert.deepEqual(
          await retriever.retrieve(query, signal, { ...scope, channel: 'onsite' }),
          [],
        );
        assert.deepEqual(
          await retriever.retrieve(query, signal, { ...scope, sessionId: 'gd-2026-cn006-008-030' }),
          [],
        );
        await withLiveAgent(async (app, db) => {
          const { message, tasks } = await ask(app, db, query);
          const policy = tasks.find((task) => task.plan.type === 'knowledge');
          const cited = policy?.result?.sources.find((s) => s.id === c.locations[0].chunkId);
          t.diagnostic(
            JSON.stringify({
              digest,
              matched: !!cited,
              outcomes: tasks.map((a) => a.result?.outcome),
              answer: message.content.slice(0, 160),
            }),
          );
          assert.ok(cited?.excerpt.includes(quote));
          assert.match(message.content, /5,?000\s*元起/u);
        });
      }, signal);
    } finally {
      for (const key of ['KNOWLEDGE_SOURCES_PATH', 'RAGFLOW_DATASET_IDS']) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
      await unlink(file).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
      await rmdir(dir);
    }
  },
);
