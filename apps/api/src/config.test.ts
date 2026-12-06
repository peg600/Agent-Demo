import { describe, expect, it } from 'vitest';
import { readConfig, readWorkerConfig } from './config.js';

describe('local development configuration', () => {
  it('starts without database or external API credentials', () => {
    expect(readConfig({ DEEPSEEK_API_KEY: '', DATABASE_URL: '' })).toEqual({
      host: '127.0.0.1',
      port: 3001,
      logLevel: 'info',
    });
  });

  it('accepts an explicit test port', () => {
    expect(readConfig({ API_PORT: '3101' }).port).toBe(3101);
  });

  it.each(['0', '65536', 'not-a-port'])('rejects invalid port %s', (API_PORT) => {
    expect(() => readConfig({ API_PORT })).toThrow();
  });

  it('supports an explicit container bind address and rejects arbitrary hostnames', () => {
    expect(readConfig({ API_HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
    expect(() => readConfig({ API_HOST: 'invalid-host' })).toThrow();
  });
});

describe('worker process configuration', () => {
  it('runs one slot by default and accepts explicit concurrency up to 16', () => {
    expect(readWorkerConfig({}).concurrency).toBe(1);
    expect(readWorkerConfig({ WORKER_CONCURRENCY: '2' }).concurrency).toBe(2);
    expect(readWorkerConfig({ WORKER_CONCURRENCY: '16' }).concurrency).toBe(16);
  });

  it.each(['', '-2', '0', '1.5', '17', 'many'])('rejects invalid concurrency %j', (value) => {
    expect(() => readWorkerConfig({ WORKER_CONCURRENCY: value })).toThrow(/WORKER_CONCURRENCY/);
  });
});
