import { afterEach, describe, expect, it, vi } from 'vitest';
import { liveHealthSchema, readyHealthSchema } from '@gard/contracts';
import type { createLazyPool } from './db/pool.js';
import { buildApp } from './app.js';
import { createReadiness } from './readiness.js';

const config = {
  DATABASE_URL: 'postgresql://business.example.test/demo',
  CHECKPOINT_DATABASE_URL: 'postgresql://checkpoints.example.test/demo',
  SESSION_SECRET: 'test-only-secret-with-over-thirty-two-characters',
  DEEPSEEK_API_KEY: 'test-only-model-key',
};

function pool() {
  const query = vi
    .fn<(sql: string) => Promise<{ rows: { supports_skip: boolean }[] }>>()
    .mockResolvedValue({ rows: [{ supports_skip: true }] });
  const release = vi.fn<(discard: boolean) => void>();
  const connect = vi.fn().mockResolvedValue({ query, release });
  const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  return { query, release, connect, close, get: () => ({ connect }) };
}

function fixture(env: NodeJS.ProcessEnv = config) {
  const business = pool();
  const checkpoints = pool();
  const readiness = createReadiness(env, {
    business: business as unknown as ReturnType<typeof createLazyPool>,
    checkpoints: checkpoints as unknown as ReturnType<typeof createLazyPool>,
  });
  const app = buildApp('silent', { readiness });
  return { business, checkpoints, app, ready: () => app.inject({ url: '/health/ready' }) };
}

describe('GET /health/ready', () => {
  let app: ReturnType<typeof buildApp> | undefined;
  afterEach(async () => {
    await app?.close();
  });

  it('checks both configured databases and returns a non-cacheable ready result', async () => {
    const check = fixture();
    app = check.app;
    const response = await check.ready();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(readyHealthSchema.parse(response.json())).toEqual({
      status: 'ready',
      service: 'gard-api',
      checks: {
        database: 'ok',
        databaseSchema: 'ok',
        checkpointDatabase: 'ok',
        checkpointSchema: 'ok',
        sessionConfig: 'ok',
        modelConfig: 'ok',
      },
    });
    expect(check.business.query).toHaveBeenCalledWith(
      expect.stringMatching(
        /chat_follow_up, r\.checkpoint_id[\s\S]*response_deadline_at[\s\S]*subjects\[1\][\s\S]*LIMIT 0/,
      ),
    );
    expect(check.checkpoints.query).toHaveBeenCalledWith(
      expect.stringMatching(
        /workflow\.checkpoint_writes[\s\S]*workflow\.checkpoints[\s\S]*LIMIT 0/,
      ),
    );
    expect(check.business.release).toHaveBeenCalledWith(false);
    expect(check.checkpoints.release).toHaveBeenCalledWith(false);
  });

  it('rejects a pre-0012 workflow schema even when all online columns exist', async () => {
    const check = fixture();
    app = check.app;
    check.business.query.mockResolvedValueOnce({ rows: [{ supports_skip: false }] });
    const response = await check.ready();
    expect(response.statusCode).toBe(503);
    expect(response.json().checks).toMatchObject({ database: 'ok', databaseSchema: 'missing' });
    expect(check.business.query).toHaveBeenCalledWith(
      expect.stringContaining('workflow_tasks_status'),
    );
    expect(check.business.query).not.toHaveBeenCalledWith(
      expect.stringContaining('app.ingestion_'),
    );
  });

  it('reports missing settings without touching an unconfigured database', async () => {
    const check = fixture({});
    app = check.app;
    const response = await check.ready();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: 'not_ready',
      service: 'gard-api',
      checks: {
        database: 'missing',
        databaseSchema: 'not_checked',
        checkpointDatabase: 'missing',
        checkpointSchema: 'not_checked',
        sessionConfig: 'missing',
        modelConfig: 'missing',
      },
    });
    expect(check.business.connect).not.toHaveBeenCalled();
    expect(check.checkpoints.connect).not.toHaveBeenCalled();
  });

  it('separates connectivity from schema failures and keeps liveness independent', async () => {
    const check = fixture();
    app = check.app;
    check.business.query.mockRejectedValueOnce({ code: '42703', message: config.SESSION_SECRET });
    check.checkpoints.connect.mockRejectedValueOnce(new Error(config.CHECKPOINT_DATABASE_URL));
    const response = await check.ready();
    expect(response.statusCode).toBe(503);
    expect(response.json().checks).toMatchObject({
      database: 'ok',
      databaseSchema: 'missing',
      checkpointDatabase: 'unavailable',
      checkpointSchema: 'not_checked',
    });
    expect(response.body).not.toContain(config.SESSION_SECRET);
    expect(response.body).not.toContain(config.CHECKPOINT_DATABASE_URL);
    expect(check.business.release).toHaveBeenCalledWith(true);
    const live = await app.inject({ url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expect(liveHealthSchema.parse(live.json())).toEqual({ status: 'ok', service: 'gard-api' });
    expect(check.business.connect).toHaveBeenCalledOnce();
  });

  it('reports malformed session and model settings and failing checkpoint reads', async () => {
    const check = fixture({
      ...config,
      WEB_ORIGIN: 'https://example.test/ui',
      DEEPSEEK_BASE_URL: 'https://secret-user:secret-password@model.example.test/v1',
    });
    app = check.app;
    check.checkpoints.query.mockRejectedValueOnce({ code: '42501' });
    const response = await check.ready();
    expect(response.statusCode).toBe(503);
    expect(response.json().checks).toMatchObject({
      checkpointDatabase: 'ok',
      checkpointSchema: 'unavailable',
      sessionConfig: 'invalid',
      modelConfig: 'invalid',
    });
    expect(response.body).not.toContain('secret-password');
  });
});
