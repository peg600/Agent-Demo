import { describe, expect, it, vi } from 'vitest';
import { digest } from './queue-snapshot.js';
import { inspectDocling, withTestDataset } from './ragflow-stage.js';

const env = {
  GARD_LIVE_DOCLING: '1',
  RAGFLOW_API_KEY: 'test-only',
  RAGFLOW_BASE_URL: 'http://127.0.0.1:8080',
  RAGFLOW_DATASET_IDS: 'online, protected',
};
const base = env.RAGFLOW_BASE_URL + '/api/v1/datasets';
const pdf = {
  format: 'pdf',
  digest: 'a'.repeat(64),
  blocks: [
    { location: 'page:1', text: '演示须知。第一条。' },
    { location: 'page:2', text: '第二条。' },
  ],
};
const document = { id: 'doc', dataset_id: 'scratch' };
const chunks = pdf.blocks.map(({ text }, i) => ({
  id: 'chunk-' + i,
  dataset_id: document.dataset_id,
  document_id: document.id,
  content: text,
  available: true,
}));

function mockRagflow(
  options: {
    created?: { id?: string; name?: string };
    onCreate?: () => void;
    documentDataset?: string;
    written?: Partial<(typeof chunks)[number]>;
    read?: typeof chunks;
    deleted?: number;
  } = {},
) {
  const removed: unknown[] = [];
  let writes = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.redirect).toBe('error');
    init?.signal?.throwIfAborted();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (data: unknown) => Response.json({ code: 0, data });
    switch (init?.method + ' ' + url) {
      case 'POST ' + base:
        expect(body.name).toMatch(/^gard-e2e-docling-/);
        options.onCreate?.();
        return ok({ id: 'scratch', name: body.name, ...options.created });
      case 'POST ' + base + '/scratch/documents?type=empty':
        return ok({ ...document, dataset_id: options.documentDataset ?? 'scratch' });
      case 'POST ' + base + '/scratch/documents/doc/chunks': {
        const chunk = chunks[writes++]!;
        expect(body).toEqual({ content: chunk.content });
        return ok({ chunk: { ...chunk, ...options.written } });
      }
      case 'GET ' + base + '/scratch/documents/doc/chunks?page_size=100':
        return ok({ chunks: options.read ?? [...chunks].reverse() });
      case 'DELETE ' + base:
        removed.push(body);
        return ok({ success_count: options.deleted ?? 1 });
      default:
        throw new Error('Unexpected RAGFlow request');
    }
  });
  const controller = new AbortController();
  const stage = (source: unknown = pdf) =>
    withTestDataset((sink) => sink.stage(source), controller.signal, env, fetcher);
  return { fetcher, stage, removed, controller };
}

describe('Docling block validation', () => {
  it('keeps PDF pages and Word paragraphs and tables as separate source locations', () => {
    expect(inspectDocling(pdf).quality).toEqual({ clauses: 2, issues: [] });
    const blocks = [
      { location: '#/texts/1', text: '提货说明' },
      { location: '#/tables/0', text: '| 事项 | 材料 |\n| 提货 | 提货单 |' },
    ];
    expect(inspectDocling({ ...pdf, format: 'docx', blocks }).blocks).toEqual(blocks);
  });

  it('rejects gaps, duplicate references, mixed formats and document-provided destinations', () => {
    const source = (format: string, ...locations: string[]) => ({
      ...pdf,
      format,
      blocks: locations.map((location) => ({ location, text: '演示' })),
    });
    for (const bad of [
      source('pdf', 'page:1', 'page:3'),
      source('pdf', '#/texts/1'),
      source('docx', 'page:1'),
      source('docx', '#/texts/0', '#/texts/0'),
      { ...pdf, datasetId: 'online' },
    ])
      expect(() => inspectDocling(bad)).toThrow();
  });

  it('flags damaged and empty pages and stops before creating a document', async () => {
    const damaged = {
      ...pdf,
      blocks: [
        { location: 'page:1', text: '坏\uFFFD字' },
        { location: 'page:2', text: '' },
      ],
    };
    expect(inspectDocling(damaged).quality.issues).toMatchObject([
      { chunk: 0, code: 'damaged' },
      { chunk: 1, code: 'empty' },
    ]);
    const mock = mockRagflow();
    await expect(mock.stage(damaged)).rejects.toThrow('needs review');
    expect(mock.fetcher).toHaveBeenCalledTimes(2);
    expect(mock.removed).toEqual([{ ids: ['scratch'] }]);
  });
});

describe('disposable RAGFlow staging', () => {
  it('refuses disabled, unauthenticated or nonlocal requests before calling fetch', async () => {
    const { fetcher, controller } = mockRagflow();
    for (const override of [
      { GARD_LIVE_DOCLING: '0' },
      { RAGFLOW_API_KEY: '' },
      { RAGFLOW_BASE_URL: 'http://127.0.0.1:8080@example.test' },
      { RAGFLOW_BASE_URL: 'http://127.0.0.1:8080/another' },
    ]) {
      await expect(
        withTestDataset(async () => {}, controller.signal, { ...env, ...override }, fetcher),
      ).rejects.toThrow('disabled');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([{ id: 'protected' }, { name: 'existing' }, { id: '../online' }])(
    'does not write to or delete an unverified dataset %o',
    async (created) => {
      const mock = mockRagflow({ created });
      await expect(mock.stage()).rejects.toThrow();
      expect(mock.fetcher).toHaveBeenCalledOnce();
      expect(mock.removed).toEqual([]);
    },
  );

  it('verifies out-of-order readback by ID and retains only locations and digests', async () => {
    const mock = mockRagflow();
    await expect(mock.stage()).resolves.toEqual({
      datasetId: 'scratch',
      documentId: 'doc',
      digest: pdf.digest,
      locations: pdf.blocks.map(({ location, text }, i) => ({
        location,
        chunkId: chunks[i]!.id,
        hash: digest(text),
      })),
    });
    expect(mock.removed).toEqual([{ ids: ['scratch'] }]);
  });

  it.each([
    { documentDataset: 'online' },
    { written: { document_id: 'other' } },
    { written: { dataset_id: 'online' } },
    { written: { content: '被改写' } },
    { written: { id: 'duplicate' } },
    { read: chunks.slice(1) },
    ...[
      { id: 'unknown' },
      { dataset_id: 'online' },
      { document_id: 'other' },
      { content: '被改写' },
      { available: false },
    ].map((change) => ({
      read: [{ ...chunks[0]!, ...change }, chunks[1]!],
    })),
  ])(
    'rejects inconsistent writes or readback and cleans up only its dataset %#',
    async (options) => {
      const mock = mockRagflow(options);
      await expect(mock.stage()).rejects.toThrow(
        /Wrong dataset|differs from source|readback failed/,
      );
      expect(mock.removed).toEqual([{ ids: ['scratch'] }]);
    },
  );

  it('does not create after cancellation and cleans up a late creation with a fresh signal', async () => {
    const before = mockRagflow();
    before.controller.abort();
    await expect(before.stage()).rejects.toMatchObject({ name: 'AbortError' });
    expect(before.fetcher).not.toHaveBeenCalled();
    const late = mockRagflow({ onCreate: () => late.controller.abort() });
    await expect(late.stage()).rejects.toMatchObject({ name: 'AbortError' });
    expect(late.fetcher).toHaveBeenCalledTimes(2);
    expect(late.removed).toEqual([{ ids: ['scratch'] }]);
  });

  it('surfaces missing cleanup acknowledgement even when readback succeeded', async () => {
    const mock = mockRagflow({ deleted: 0 });
    await expect(mock.stage()).rejects.toThrow('cleanup failed');
    expect(mock.removed).toEqual([{ ids: ['scratch'] }]);
  });
});
