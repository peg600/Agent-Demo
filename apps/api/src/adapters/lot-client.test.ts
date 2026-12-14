import { describe, it, expect, vi } from 'vitest';
import { lotReadAlias } from '@gard/contracts';
import { createOnlineLots, lotTransport } from './lot-client.js';

const credentials = { LOT_ES_USER: 'lot_reader', LOT_ES_PASSWORD: 'test' };
describe('online lot transport', () => {
  it('only sends the read credential to the dedicated ES alias', async () => {
    const send = vi.fn<typeof fetch>(async (url) =>
      Response.json(String(url).endsWith('/embed') ? [[1, 2]] : {}),
    );
    const service = lotTransport(credentials, send);
    const signal = new AbortController().signal;
    await service.search(lotReadAlias, {}, signal);
    await service.embedding.embed('游鱼', signal);
    expect(send.mock.calls[0]?.[0]).toBe('http://es01:9200/auction_lots_read/_search');
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: expect.stringMatching(/^Basic /) },
    });
    expect(send.mock.calls[1]?.[1]?.headers).not.toHaveProperty('Authorization');
    await expect(service.search('other' as typeof lotReadAlias, {}, signal)).rejects.toThrow(
      'alias',
    );
    expect(send).toHaveBeenCalledTimes(2);
  });
  it('requires a trusted endpoint and non-bootstrap account or explicit anonymous mode', () => {
    expect(createOnlineLots({})).toBeUndefined();
    expect(() => lotTransport({})).toThrow();
    expect(() => lotTransport({ ...credentials, LOT_ES_USER: 'elastic' })).toThrow();
    expect(() => lotTransport({ ...credentials, LOT_ES_URL: 'http://example.com' })).toThrow();
    expect(() => lotTransport({ ...credentials, LOT_TEI_URL: 'http://example.com' })).toThrow();
    expect(() => lotTransport({ ...credentials, LOT_ES_ANONYMOUS: 'true' })).toThrow();
    expect(lotTransport({ LOT_ES_ANONYMOUS: 'true' })).toBeDefined();
  });
});
