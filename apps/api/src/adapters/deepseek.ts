import OpenAI from 'openai';
import type { ResponseCreateParamsNonStreaming } from 'openai/resources/responses/responses';
import { z } from 'zod';
import { AgentError, bounded, checkAbort, integerSetting } from '../agent/errors.js';
import { recordOperation } from './tracing.js';

export interface StructuredModel {
  generate<T>(
    name: string,
    schema: z.ZodType<T>,
    system: string,
    input: unknown,
    signal: AbortSignal,
    options?: { maxOutputTokens?: number; retryTransient?: boolean },
  ): Promise<T>;
}

const envelopeSchema = z.object({
  status: z.literal('completed'),
  output: z.array(z.looseObject({ type: z.string() })),
});
const incompleteResponseSchema = z.object({
  status: z.literal('incomplete'),
  incomplete_details: z.object({ reason: z.enum(['max_output_tokens', 'content_filter']) }),
});
type IncompleteReason = z.infer<typeof incompleteResponseSchema>['incomplete_details']['reason'];

class IncompleteModelOutput extends AgentError {
  constructor(readonly reason: IncompleteReason) {
    super(
      'MODEL_OUTPUT',
      reason === 'max_output_tokens' ? '模型回答超出长度限制。' : '模型未能完成本次回答。',
    );
  }
}

const messageSchema = z.object({
  role: z.literal('assistant'),
  status: z.literal('completed'),
  content: z.array(z.object({ type: z.literal('output_text'), text: z.string() })).min(1),
});

const usageSchema = z.object({
  input_tokens: z.int().nonnegative(),
  output_tokens: z.int().nonnegative(),
  total_tokens: z.int().nonnegative(),
});

const defaultBaseUrl = 'https://api.deepseek.com';
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const transientStatuses = new Set([408, 500, 502, 503, 504]);

export function readModelName(env: NodeJS.ProcessEnv) {
  return env.DEEPSEEK_CHAT_MODEL?.trim() || 'deepseek-flash';
}

export function readModelBaseUrl(env: NodeJS.ProcessEnv) {
  try {
    const url = new URL(env.DEEPSEEK_BASE_URL ?? defaultBaseUrl);
    const official = url.origin === defaultBaseUrl;
    const localFixture =
      loopbackHosts.has(url.hostname) && ['https:', 'http:'].includes(url.protocol);
    if (
      (official || localFixture) &&
      url.pathname === '/' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return url.origin;
    }
  } catch {
    // Configuration errors must not include the configured URL.
  }
  throw new AgentError('AGENT_CONFIG', '智能服务配置不完整。');
}

function invalidOutput() {
  return new AgentError('MODEL_OUTPUT', '模型未能生成有效结果。');
}

function unavailable(retryable = false) {
  return new AgentError('MODEL_UNAVAILABLE', '模型服务暂不可用，请稍后重试。', retryable);
}

// Planning and full evidence synthesis benefit from reasoning. The other operations
// are short, time-budgeted classification, extraction or ranking calls.
const highReasoningOperations = new Set(['customer_plan', 'customer_plan_v2', 'grounded_answer']);

async function requestResponse(
  client: OpenAI,
  body: ResponseCreateParamsNonStreaming,
  signal: AbortSignal,
) {
  try {
    const response = await client.responses.create(body, { signal }).asResponse();
    return (await response.json()) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidOutput();
    if (error instanceof OpenAI.APIError && error.status !== undefined) {
      throw unavailable(transientStatuses.has(error.status));
    }
    throw unavailable(true);
  }
}

function responseText(payload: unknown): string {
  const response = envelopeSchema.safeParse(payload);
  if (!response.success) {
    const incomplete = incompleteResponseSchema.safeParse(payload);
    if (incomplete.success)
      throw new IncompleteModelOutput(incomplete.data.incomplete_details.reason);
    throw invalidOutput();
  }
  const messages = response.data.output.filter((item) => item.type === 'message');
  if (messages.length !== 1) throw invalidOutput();
  const message = messageSchema.safeParse(messages[0]);
  if (!message.success) throw invalidOutput();
  return message.data.content.map((part) => part.text).join('');
}

export function createStructuredModel(env: NodeJS.ProcessEnv = process.env): StructuredModel {
  return {
    async generate(name, schema, system, input, signal, options) {
      checkAbort(signal);
      const apiKey = env.DEEPSEEK_API_KEY?.trim();
      if (!apiKey)
        throw new AgentError('MODEL_NOT_CONFIGURED', '尚未配置模型服务，请检查服务端配置。');
      const model = readModelName(env);
      const timeout = integerSetting(env, 'MODEL_TIMEOUT_MS', 60000, 120000);
      const client = new OpenAI({
        apiKey,
        baseURL: readModelBaseUrl(env),
        adminAPIKey: null,
        organization: null,
        project: null,
        maxRetries: 0,
        timeout,
        logLevel: 'off',
        // Only these headers may leave for DeepSeek, even if the host also
        // configures OPENAI_CUSTOM_HEADERS for another application.
        fetchOptions: { redirect: 'manual' },
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          }),
      });
      const effort = highReasoningOperations.has(name) ? 'high' : 'none';
      const body: ResponseCreateParamsNonStreaming = {
        model,
        instructions: system,
        input: JSON.stringify(input),
        text: {
          format: {
            type: 'json_schema',
            name,
            schema: z.toJSONSchema(schema, { target: 'draft-7' }),
          },
        },
        max_output_tokens: options?.maxOutputTokens ?? 4000,
        reasoning: { effort },
      };

      for (let attempt = 1; ; attempt++) {
        const startedAt = Date.now();
        let usageDetails: { input: number; output: number; total: number } | undefined;
        try {
          const payload = await bounded(signal, timeout, (requestSignal) =>
            requestResponse(client, body, requestSignal),
          );
          const usage = usageSchema.safeParse(
            typeof payload === 'object' && payload !== null && 'usage' in payload
              ? payload.usage
              : undefined,
          );
          if (usage.success) {
            const { input_tokens: input, output_tokens: output, total_tokens: total } = usage.data;
            usageDetails = { input, output, total };
          }
          const output = responseText(payload);
          let parsed;
          try {
            parsed = schema.parse(JSON.parse(output));
          } catch {
            throw invalidOutput();
          }
          await recordOperation('generation', name, startedAt, {
            model,
            metadata: { attempt, highReasoning: effort === 'high' },
            ...(usageDetails && { usageDetails }),
          });
          return parsed;
        } catch (error) {
          const statusMessage = signal.aborted
            ? 'RUN_CANCELLED'
            : error instanceof AgentError &&
                (error.code === 'MODEL_OUTPUT' || error.code === 'TOOL_TIMEOUT')
              ? error.code
              : 'MODEL_UNAVAILABLE';
          await recordOperation('generation', name, startedAt, {
            model,
            level: 'ERROR',
            statusMessage,
            metadata: {
              attempt,
              highReasoning: effort === 'high',
              ...(error instanceof IncompleteModelOutput && { [error.reason]: true }),
            },
            ...(usageDetails && { usageDetails }),
          });
          checkAbort(signal);
          if (error instanceof AgentError) {
            // Quota, rate and authorization failures are not automatically retried.
            if (error.retryable && attempt === 1 && options?.retryTransient !== false) {
              await bounded(
                signal,
                1000,
                () => new Promise<void>((resolve) => setTimeout(resolve, 250)),
              );
              continue;
            }
            throw error;
          }
          throw unavailable();
        }
      }
    },
  };
}
