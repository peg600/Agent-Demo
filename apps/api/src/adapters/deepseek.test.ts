import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createStructuredModel } from './deepseek.js';

const schema = z.strictObject({ author: z.string() });
const env = { DEEPSEEK_API_KEY: 'fixture-deepseek-key' };

function generate(config: NodeJS.ProcessEnv = env) {
  return createStructuredModel(config).generate(
    'catalogue_filter',
    schema,
    '抽取拍品作者。',
    { question: '推荐齐白石的拍品' },
    new AbortController().signal,
  );
}

function completed(text: string) {
  return {
    status: 'completed',
    output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: '应跳过的内容' }] },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text }],
      },
    ],
  };
}

describe('DeepSeek structured generation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends the Zod schema to DeepSeek Responses with the default model', async () => {
    vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'X-Private: fixture-only');
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(completed(JSON.stringify({ author: '齐白石' }))));
    vi.stubGlobal('fetch', request);
    await expect(generate()).resolves.toEqual({ author: '齐白石' });
    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe('https://api.deepseek.com/responses');
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'manual',
    });
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture-deepseek-key');
    expect(new Headers(options?.headers).has('x-private')).toBe(false);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      model: 'deepseek-flash',
      instructions: '抽取拍品作者。',
      input: JSON.stringify({ question: '推荐齐白石的拍品' }),
      text: {
        format: {
          type: 'json_schema',
          name: 'catalogue_filter',
          schema: {
            type: 'object',
            properties: { author: { type: 'string' } },
            required: ['author'],
            additionalProperties: false,
          },
        },
      },
      max_output_tokens: 4000,
      reasoning: { effort: 'none' },
    });
  });

  it.each(['customer_plan', 'customer_plan_v2', 'grounded_answer'])(
    'uses high reasoning for %s and only returns the final message',
    async (operation) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(completed('{"author":"齐白石"}')));
      vi.stubGlobal('fetch', request);
      await expect(
        createStructuredModel(env).generate(
          operation,
          schema,
          'test',
          {},
          new AbortController().signal,
        ),
      ).resolves.toEqual({ author: '齐白石' });
      expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body)).reasoning.effort).toBe('high');
    },
  );

  it('rejects an incomplete result even if its text can be parsed', async () => {
    const payload = { ...completed('{"author":"齐白石"}'), status: 'incomplete' };
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
    vi.stubGlobal('fetch', request);
    await expect(generate()).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(['max_output_tokens', 'content_filter'])(
    'preserves the safe incomplete reason %s',
    async (reason) => {
      const payload = {
        ...completed('{"author":"齐白石"}'),
        status: 'incomplete',
        incomplete_details: { reason },
      };
      const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
      vi.stubGlobal('fetch', request);
      await expect(generate()).rejects.toMatchObject({ code: 'MODEL_OUTPUT', reason });
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it('bounds a stalled response and retries only once', async () => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal('fetch', request);
    const result = expect(generate({ ...env, MODEL_TIMEOUT_MS: '5' })).rejects.toMatchObject({
      code: 'TOOL_TIMEOUT',
    });
    await vi.advanceTimersByTimeAsync(300);
    await result;
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([, options]) => options?.signal?.aborted)).toBe(true);
  });

  it('uses the smaller token budget and makes only one request on the fast path', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 503 }));
    vi.stubGlobal('fetch', request);
    await expect(
      createStructuredModel(env).generate(
        'grounded_answer_fast',
        schema,
        'test',
        {},
        new AbortController().signal,
        { maxOutputTokens: 800, retryTransient: false },
      ),
    ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      max_output_tokens: 800,
    });
  });

  it('rejects the OpenAI endpoint and does not use an old key', async () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', request);
    await expect(generate({ OPENAI_API_KEY: 'old-key' })).rejects.toMatchObject({
      code: 'MODEL_NOT_CONFIGURED',
    });
    await expect(
      generate({ ...env, DEEPSEEK_BASE_URL: 'https://api.openai.com' }),
    ).rejects.toMatchObject({ code: 'AGENT_CONFIG' });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([302, 401, 429])('does not retry or expose the body of HTTP %s', async (status) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('private provider response', {
        status,
        headers: { Location: 'https://another.example.test' },
      }),
    );
    vi.stubGlobal('fetch', request);
    await expect(generate()).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
      message: '模型服务暂不可用，请稍后重试。',
      retryable: false,
    });
    expect(request).toHaveBeenCalledOnce();
  });
});
