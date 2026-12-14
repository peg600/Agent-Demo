import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planShadow, snapshotPath } from './source-plan.js';

const now = new Date('2026-12-14T00:00:00Z');
const document = {
  title: '秋拍第一阶段',
  url: 'https://example.org/results',
  kind: 'schedule',
  chunks: ['第一段', '第二段'],
};
const snapshot = {
  checkedOn: '2026-12-06',
  timezone: 'Asia/Shanghai',
  documents: [document],
};
const source = {
  datasetId: 'data',
  documentId: 'doc',
  title: document.title,
  url: document.url,
  version: 'original',
  approved: true,
  effectiveAt: now.toISOString(),
  expiresAt: '2027-01-05T00:00:00+08:00',
};
const manifest = { sources: [source] };
const first = (patch: Record<string, unknown> = {}) =>
  planShadow({ sources: [{ ...source, ...patch }] }, snapshot, now).rows[0]!;

describe('source shadow migration', () => {
  it('pairs every checked-in document with an independently ordered synthetic inventory', () => {
    const corpus = JSON.parse(
      readFileSync(new URL('../../../' + snapshotPath, import.meta.url), 'utf8'),
    ) as typeof snapshot;
    const sources = corpus.documents.map(({ title, url }, i) => ({
      ...source,
      title,
      url,
      documentId: 'fixture-' + i,
    }));
    const plan = planShadow({ sources: sources.reverse() }, corpus, now);
    expect(plan.report).toMatchObject({
      sources: 21,
      distinctUrls: 20,
      chunks: 86,
      unknownScope: 21,
    });
    expect(new Set(plan.rows.map((r) => r.source_key)).size).toBe(21);
    expect(plan.rows[0]?.source_ref).toBe(snapshotPath + '#/documents/20');
    expect(planShadow({ sources }, corpus, now)).toEqual(plan);
  });

  it('retains a stable source across reindexing but binds the version to its evidence and validity', () => {
    const old = first();
    const remapped = first({ datasetId: 'another', documentId: 'changed' });
    expect(remapped.source_key).toBe(old.source_key);
    expect(remapped.version_id).toBe(old.version_id);
    expect(old.scope).toEqual({ kind: 'unknown' });
    for (const updated of [
      first({ scope: { kind: 'general' } }),
      first({
        scope: { kind: 'session', eventId: 'gd-2026-cn006', sessionId: 'gd-2026-cn006-008-024' },
      }),
      first({ expiresAt: '2027-02-05T00:00:00+08:00' }),
      first({ approved: false }),
    ]) {
      expect(updated.source_key).toBe(old.source_key);
      expect(updated.version_id).not.toBe(old.version_id);
      expect(updated.embedding_key).toBe(old.embedding_key);
    }
    const revised = planShadow(
      manifest,
      {
        ...snapshot,
        documents: [{ ...document, chunks: [...document.chunks].reverse() }],
      },
      now,
    ).rows[0]!;
    expect(revised.version_id).not.toBe(old.version_id);
    expect(revised.embedding_key).not.toBe(old.embedding_key);
  });

  it('accounts for legacy approval and the half-open validity window without publishing', () => {
    expect(planShadow(manifest, snapshot, now).report.legacyEligible).toBe(1);
    expect(planShadow(manifest, snapshot, new Date(+now - 1)).report.legacyEligible).toBe(0);
    expect(planShadow(manifest, snapshot, new Date(source.expiresAt)).report).toMatchObject({
      expired: 1,
      legacyEligible: 0,
    });
    expect(
      planShadow({ sources: [{ ...source, approved: false }] }, snapshot, now).report,
    ).toMatchObject({ unapproved: 1, legacyEligible: 0 });
  });

  it('refuses incomplete, ambiguous, or invalid mappings', () => {
    expect(() => planShadow({ sources: [] }, snapshot, now)).toThrow();
    expect(() => first({ title: 'another' })).toThrow();
    expect(() => first({ scope: { kind: 'session' } })).toThrow();
    expect(() => first({ expiresAt: source.effectiveAt })).toThrow();
    expect(() =>
      planShadow(
        { sources: [source, { ...source, documentId: 'other' }] },
        { ...snapshot, documents: [document, { ...document, title: '秋拍第二阶段' }] },
        now,
      ),
    ).toThrow();
    expect(() =>
      planShadow(manifest, { ...snapshot, documents: [document, document] }, now),
    ).toThrow();
  });
});
