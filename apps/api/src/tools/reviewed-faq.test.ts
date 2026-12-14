import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as releases from '../adapters/knowledge-releases.js';
import {
  createReviewedFaqLookup,
  isSimpleKnowledgeQuestion,
  matchReviewedFaq,
} from './reviewed-faq.js';

const now = new Date('2026-12-06T12:00:00Z');
const entry = {
  questions: ['在哪儿查看拍卖图录？', '图录在哪里看'],
  answer: '打开本地演示拍卖目录查看图录。',
  details: '目录支持按拍品类别筛选。',
  approved: true,
  effectiveAt: now.toISOString(),
  expiresAt: '2027-01-01T00:00:00+08:00',
  source: {
    id: 'reviewed-example',
    documentId: 'reviewed-doc',
    title: '演示图录说明',
    url: 'https://example.com/catalogue',
    version: 'review-1',
    excerpt: '本地演示拍卖目录提供图录浏览。',
  },
};

describe('reviewed FAQ and independent question scope', () => {
  it('answers only the exact current reviewed question with its versioned source', () => {
    const find = (question: string) => matchReviewedFaq({ entries: [entry] }, question, now);
    expect(find(' 在哪儿查看拍卖图录? ')).toMatchObject({
      answer: entry.answer,
      details: entry.details,
      source: entry.source,
    });
    expect(find('图录在哪里看')).toMatchObject({ answer: entry.answer });
    expect(find('图录在哪里看，帮我预约')).toBeNull();
    expect(find('图录在哪里')).toBeNull();
  });

  it('fails closed for ambiguous, unpublished, expired or malformed answers', () => {
    for (const entries of [
      [entry, { ...entry, answer: '不同答案' }],
      [{ ...entry, approved: false }],
      [{ ...entry, effectiveAt: '2026-12-01T00:00:00Z', expiresAt: now.toISOString() }],
      [{ ...entry, effectiveAt: '2026-12-07T00:00:00Z' }],
      [{ ...entry, source: { ...entry.source, url: 'javascript:alert(1)' } }],
      [{ ...entry, source: { ...entry.source, version: '' } }],
    ]) {
      expect(matchReviewedFaq({ entries }, entry.questions[0]!, now)).toBeNull();
    }
  });

  it('rechecks the published source and audience on FAQ replay and cannot fall back on a database failure', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'gard-faq-'));
    const file = join(folder, 'faq.json');
    const active = {
      ...entry,
      effectiveAt: '2020-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    };
    const doc = {
      documentId: entry.source.documentId,
      datasetId: 'd',
      title: entry.source.title,
      version: entry.source.version,
      url: entry.source.url,
      approved: true,
      effectiveAt: active.effectiveAt,
      expiresAt: active.expiresAt,
    };
    const db = vi.spyOn(releases, 'publishedDocuments');
    try {
      await writeFile(file, JSON.stringify({ entries: [active] }));
      const find = createReviewedFaqLookup({
        KNOWLEDGE_FAQ_PATH: file,
        KNOWLEDGE_RELEASES: 'database',
      });
      const ask = () => find(entry.questions[0]!, new AbortController().signal);
      db.mockResolvedValueOnce({ sources: [doc] })
        .mockResolvedValueOnce({ sources: [] })
        .mockResolvedValueOnce({ sources: [{ ...doc, version: 'other' }] })
        .mockResolvedValueOnce({ sources: [{ ...doc, scope: { kind: 'general', role: 'buyer' } }] })
        .mockRejectedValueOnce(new Error('Database offline'));
      await expect(ask()).resolves.toMatchObject({ answer: entry.answer });
      await expect(ask()).resolves.toBeNull();
      await expect(ask()).resolves.toBeNull();
      await expect(ask()).resolves.toBeNull();
      await expect(ask()).rejects.toThrow('Database offline');
      expect(db).toHaveBeenCalledTimes(5);
    } finally {
      db.mockRestore();
      await unlink(file);
      await rmdir(folder);
    }
  });
  it('recognizes only self-contained, low-risk navigation and definition phrases', () => {
    expect(isSimpleKnowledgeQuestion('请问在哪里查看拍卖图录？')).toBe(true);
    expect(isSimpleKnowledgeQuestion('拍卖预展是什么意思？')).toBe(true);
    for (const value of [
      '怎么看？',
      '那个拍品详情在哪里看？',
      '图录在哪里看，还有保证金怎么退？',
      '保证金什么时候退？',
      '我想预约参拍咨询',
      '最近有哪些拍卖预展',
    ]) {
      expect(isSimpleKnowledgeQuestion(value)).toBe(false);
    }
  });
});
