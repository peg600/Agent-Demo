import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { StructuredModel } from './deepseek.js';
import { createKnowledgeRetriever, type KnowledgeChunk } from './ragflow.js';
import * as releases from './knowledge-releases.js';
import { executePolicy } from '../agent/policy-graph.js';
import type { AgentTask } from '../agent/planner.js';
import { answerFastKnowledge } from '../tools/knowledge.js';
import { domainAnswerSchema } from '../agent/protocol.js';

const signal = new AbortController().signal;
const env = {
  KNOWLEDGE_RELEASES: 'database',
  RAGFLOW_API_KEY: 'test',
  RAGFLOW_DATASET_IDS: 'dataset',
  KNOWLEDGE_SOURCES_PATH: 'knowledge/sources.example.json',
};
const scope = {
  kind: 'session' as const,
  eventId: 'gd-2026-cn006',
  sessionId: 'gd-2026-cn006-008-024',
};
const role = { role: 'buyer' as const, channel: 'onsite' as const };
const fields = {
  datasetId: 'dataset',
  title: '测试竞买须知',
  version: 'v1',
  approved: true,
  url: null,
  effectiveAt: '2020-01-01T00:00:00Z',
  expiresAt: '2100-01-01T00:00:00Z',
};
const doc = { ...fields, documentId: 'doc', scope: { ...scope, ...role, lotId: '500' } };
const lot = (id: number) => ({
  eventId: scope.eventId,
  sessionId: scope.sessionId,
  lotId: String(id),
  itemCode: id,
  title: '作品' + id,
  artistName: '测试',
  recordVersion: 'a'.repeat(64),
  sourceUrl:
    'https://www.cguardian.com/auctions/item-detail?categoryId=GD-2026-CN006-008-024&auctionId=GD-2026-CN006&itemCode=' +
    id,
});
const task: AgentTask = {
  taskId: 'policy',
  type: 'knowledge',
  schemaVersion: 2,
  question: '这些作品现场竞拍买方保证金是多少？',
  dependsOn: ['catalogue'],
  bindings: [{ fromTask: 'catalogue', as: 'scope', select: 'sessionScopes' }],
  arguments: {
    q: null,
    city: null,
    category: null,
    status: null,
    dateFrom: null,
    dateTo: null,
    recommend: false,
  },
};
const model: StructuredModel = {
  async generate(name, schema) {
    if (name !== 'policy_evidence_layout') throw Error('Unexpected operation');
    return schema.parse({ mode: 'combine', selected: [1], followUp: 'none' });
  },
};
function parent() {
  return {
    ...domainAnswerSchema.parse({
      taskId: 'catalogue',
      schemaVersion: 2,
      outcome: 'answered',
      answer: '候选',
      sources: [],
      data: {
        kind: 'session_list',
        mode: 'list',
        total: 2,
        sessions: [
          {
            eventId: scope.eventId,
            sessionId: scope.sessionId,
            title: '书画专场',
            sourceUrl: null,
          },
        ],
        lots: [lot(500), lot(501)],
      },
    }),
    question: '拍品',
  };
}
const input = { ...role, lotIds: ['500'] };
function fixture() {
  const text = [
    '保证金为700元。',
    '办理时间以公告为准。',
    '仅限持有效号牌的竞买人，特别客户除外。',
    '其他章节的保证金为9999元。',
  ];
  const blocks = text.map((content, i) => ({
    id: 'c' + i,
    content,
    document_id: 'doc',
    dataset_id: 'dataset',
    similarity: 0.9,
  }));
  const locations = blocks.map((c, i) => ({
    chunkId: c.id,
    hash: createHash('sha256').update(JSON.stringify(c.content)).digest('hex'),
    location: 'page:' + i,
    chapter: i === 3 ? '第二章' : '第一章',
  }));
  const all: releases.ReleasedManifest = {
    sources: [
      doc,
      { ...doc, documentId: 'seller', scope: { ...doc.scope, role: 'seller' } },
      { ...doc, documentId: 'phone', scope: { ...doc.scope, channel: 'phone' } },
      { ...doc, documentId: 'wrongLot', scope: { ...doc.scope, lotId: '502' } },
      {
        ...doc,
        documentId: 'wrongSession',
        scope: { ...doc.scope, sessionId: 'gd-2026-cn006-009-024' },
      },
      { ...doc, documentId: 'unapproved', approved: false },
    ],
    locations: new Map([['doc', locations]]),
  };
  const manifest = vi.spyOn(releases, 'publishedDocuments').mockResolvedValue(all);
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    const chunks =
      init?.method === 'POST'
        ? [blocks[0], { ...blocks[0], document_id: 'wrongLot', id: 'outside' }]
        : [...blocks].reverse();
    return Response.json({ code: 0, data: { chunks } });
  });
  const retriever = createKnowledgeRetriever(env, send);
  return { send, retriever, manifest, all, locations, blocks };
}
afterEach(() => vi.restoreAllMocks());

describe('published chapter and scope checks', () => {
  it('filters role, channel, session and lot before recall, checks hits again and reads the approved chapter in source order', async () => {
    const { retriever, send } = fixture();
    expect(await retriever.retrieve('保证金', signal, scope)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    const [anchor] = await retriever.retrieve('保证金', signal, scope, input);
    expect(anchor?.chapter).toBe('第一章');
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toMatchObject({
      document_ids: ['doc'],
    });
    const chapter = await retriever.chapter!(anchor!, signal, scope, input);
    expect(chapter.map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
    expect(await retriever.chapter!(anchor!, signal, scope, { ...input, lotIds: ['501'] })).toEqual(
      [],
    );
    expect(
      await retriever.chapter!({ ...anchor!, chapter: '第二章' }, signal, scope, input),
    ).toEqual([]);
    expect(await retriever.chapter!({ ...anchor!, version: 'v2' }, signal, scope, input)).toEqual(
      [],
    );
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('does not drop an exception two chunks away, misapply it to the next lot or accept a chapter without a budget', async () => {
    const { retriever, send } = fixture();
    const result = await executePolicy({ model, retriever }, task, [parent()], { signal });
    expect(result).toMatchObject({
      outcome: 'partial',
      data: {
        coverage: [
          {
            lotIds: ['500', '501'],
            missingLotIds: ['501'],
            lotSources: [
              { lotId: '500', sourceIds: expect.arrayContaining(['c2']) },
              { lotId: '501', sourceIds: [] },
            ],
          },
        ],
      },
    });
    expect(result.answer).toContain('特别客户除外');
    expect(result.answer).toContain('图录号 501《作品501》 · 暂无可核验的适用规定');
    expect(result.answer).not.toContain('9999');
    expect(result.sources.map((s) => s.id)).toContain('c2');
    expect(send).toHaveBeenCalledTimes(2);
    const limited = await executePolicy({ model, retriever }, task, [parent()], {
      signal,
      responseDeadlineAt: Date.now() + 2500,
    });
    expect(limited.sources).toEqual([]);
    expect(limited.answer).not.toContain('700');
  });
  it('rejects edited, oversized and newly withdrawn chapters as a unit', async () => {
    const { retriever, all, manifest, blocks, locations } = fixture();
    const [anchor] = await retriever.retrieve('保证金', signal, scope, input);
    blocks[2]!.content = '更改';
    await expect(retriever.chapter!(anchor!, signal, scope, input)).rejects.toMatchObject({
      code: 'RETRIEVAL_RESPONSE',
    });
    function replace(content: string) {
      blocks[2]!.content = content;
      locations[2]!.hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    }
    replace('a'.repeat(2001));
    expect(await retriever.chapter!(anchor!, signal, scope, input)).toEqual([]);
    replace('新条件');
    manifest
      .mockResolvedValueOnce(all)
      .mockResolvedValueOnce({ sources: [], locations: new Map() });
    expect(await retriever.chapter!(anchor!, signal, scope, input)).toEqual([]);
    manifest.mockResolvedValue({
      ...all,
      sources: [{ ...doc, expiresAt: '2020-02-01T00:00:00Z' }],
    });
    expect(await retriever.chapter!(anchor!, signal, scope, input)).toEqual([]);
  });
  it('does not substitute local files when the release database becomes unavailable', async () => {
    const { retriever, send, manifest } = fixture();
    const [anchor] = await retriever.retrieve('保证金', signal, scope, input);
    manifest.mockRejectedValue(new Error('unavailable'));
    await expect(retriever.retrieve('保证金', signal)).rejects.toMatchObject({
      code: 'KNOWLEDGE_SOURCES',
    });
    await expect(retriever.current!([anchor!], signal, scope, input)).rejects.toMatchObject({
      code: 'KNOWLEDGE_SOURCES',
    });
    await expect(
      executePolicy({ model, retriever }, task, [parent()], { signal }),
    ).rejects.toMatchObject({ code: 'KNOWLEDGE_SOURCES' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('does not read an example file when the configured PostgreSQL socket closes', async () => {
    const broken = createServer((socket) => socket.destroy());
    broken.listen(0, '127.0.0.1');
    await once(broken, 'listening');
    try {
      const address = broken.address();
      if (!address || typeof address === 'string') throw Error('Missing loopback fixture');
      const fetcher = vi.fn();
      const retriever = createKnowledgeRetriever(
        {
          ...env,
          DATABASE_URL:
            'postgresql://fixture:fixture@127.0.0.1:' + address.port + '/gard_e2e_unavailable',
        },
        fetcher,
      );
      await expect(retriever.retrieve('竞买须知', signal)).rejects.toMatchObject({
        code: 'KNOWLEDGE_SOURCES',
      });
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      broken.close();
    }
  });
  it('rechecks a fast answer after generation and never delivers a withdrawn excerpt', async () => {
    const hit: KnowledgeChunk = {
      id: 'x',
      documentId: 'doc',
      url: null,
      title: '说明',
      version: '1',
      score: 1,
      text: '原资料',
      excerpt: '原资料',
    };
    const answer = await answerFastKnowledge(
      '什么是拍卖预展？',
      {
        async generate(_n, schema) {
          return schema.parse({ answer: '原资料', citationIds: ['x'] });
        },
      },
      { retrieve: async () => [hit], current: async () => false },
      signal,
    );
    expect(answer).toMatchObject({ sources: [], feedback: 'feedback' });
    expect(answer.answer).not.toContain('原资料');
  });
});
