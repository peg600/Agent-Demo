import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FormDraft, WorkflowRun } from '@gard/contracts';
import type { FormRepository } from './agent/ports.js';
import { buildApp } from './app.js';
import { ConversationError } from './repositories/conversation-repository.js';

const secret = 'test-form-secret-at-least-32-characters';
const origin = 'http://127.0.0.1:5173';
const headers = { cookie: `gard_visitor=${'a'.repeat(43)}`, origin };
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
function setup() {
  const run: WorkflowRun = {
    id: randomUUID(),
    conversationId: randomUUID(),
    userMessageId: randomUUID(),
    status: 'queued',
    createdAt: '2026-11-27T00:00:00Z',
    updatedAt: '2026-11-27T00:00:00Z',
    errorCode: null,
    errorMessage: null,
    lastEventSequence: 2,
    interruptId: 'native-interrupt',
  };
  const draft: FormDraft = {
    id: randomUUID(),
    runId: run.id,
    conversationId: run.conversationId,
    fields: { name: null, contact: null, auctionSessionId: null, question: null, consent: null },
    version: 1,
    confirmedVersion: null,
    status: 'collecting',
    missing: ['name', 'contact', 'auctionSessionId', 'question', 'consent'],
    receipt: null,
    updatedAt: run.updatedAt,
  };
  const forms: FormRepository = {
    runtime: vi.fn(),
    draft: vi.fn().mockResolvedValue(draft),
    resume: vi.fn().mockResolvedValue({ data: run, duplicate: false }),
    pause: vi.fn(),
    close: vi.fn(),
  };
  const app = buildApp('silent', {
    formRepository: forms,
    conversationConfig: () => ({ sessionSecret: secret, webOrigin: origin }),
  });
  apps.push(app);
  const payload = {
    requestId: randomUUID(),
    interruptId: run.interruptId,
    expectedVersion: 1,
    action: 'update',
    text: '请称呼我为演示访客',
  };
  return { app, forms, run, draft, payload };
}
describe('form HTTP boundary without external services', () => {
  it('requires visitor cookie and exact Origin before a resume is accepted', async () => {
    const { app, forms, run, payload } = setup();
    expect((await app.inject({ url: `/api/runs/${run.id}/form` })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/runs/${run.id}/resume`,
          headers: { origin },
          payload,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/runs/${run.id}/resume`,
          headers: { cookie: headers.cookie },
          payload,
        })
      ).statusCode,
    ).toBe(403);
    expect(forms.resume).not.toHaveBeenCalled();
  });
  it('rejects implicit confirmation, owner injection and empty updates', async () => {
    const { app, forms, run, payload } = setup();
    const base = {
      requestId: payload.requestId,
      interruptId: payload.interruptId,
      expectedVersion: payload.expectedVersion,
      action: payload.action,
    };
    for (const invalid of [
      { ...base, action: 'confirm' },
      { ...base, action: 'confirm', confirmed: false },
      { ...payload, owner: randomUUID() },
      { ...base, fields: {} },
    ]) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/runs/${run.id}/resume`,
            headers,
            payload: invalid,
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(forms.resume).not.toHaveBeenCalled();
  });
  it('returns 202 for accepted input, 200 for same-request replay and preserves schema', async () => {
    const { app, forms, run, payload } = setup();
    const request = {
      method: 'POST' as const,
      url: `/api/runs/${run.id}/resume`,
      headers,
      payload,
    };
    expect((await app.inject(request)).statusCode).toBe(202);
    vi.mocked(forms.resume).mockResolvedValue({ data: run, duplicate: true });
    const response = await app.inject(request);
    expect(response.statusCode).toBe(200);
    expect(response.json().duplicate).toBe(true);
    expect(forms.resume).toHaveBeenLastCalledWith(
      expect.any(String),
      run.id,
      payload,
      expect.any(Date),
    );
  });
  it('accepts only the explicit confirm action and forwards the bound version/interrupt', async () => {
    const { app, forms, run } = setup();
    const payload = {
      requestId: randomUUID(),
      interruptId: run.interruptId,
      expectedVersion: 7,
      action: 'confirm',
      confirmed: true,
    };
    expect(
      (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume`, headers, payload }))
        .statusCode,
    ).toBe(202);
    expect(forms.resume).toHaveBeenLastCalledWith(
      expect.any(String),
      run.id,
      payload,
      expect.any(Date),
    );
  });
  it('returns owner/version errors without exposing database details', async () => {
    const { app, forms, run, payload } = setup();
    vi.mocked(forms.draft).mockRejectedValue(
      new ConversationError(404, 'FORM_NOT_FOUND', '未找到表单。'),
    );
    expect((await app.inject({ url: `/api/runs/${run.id}/form`, headers })).statusCode).toBe(404);
    vi.mocked(forms.resume).mockRejectedValue(
      new ConversationError(409, 'FORM_VERSION', '表单已更新，请刷新。'),
    );
    expect(
      (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/resume`, headers, payload }))
        .statusCode,
    ).toBe(409);
    vi.mocked(forms.resume).mockRejectedValue(new Error('postgres://secret:password@host'));
    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${run.id}/resume`,
      headers,
      payload,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toMatch(/password|postgres/);
  });
});
