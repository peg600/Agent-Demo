import { createHmac, randomBytes } from 'node:crypto';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  conversationIdSchema,
  clarificationListResponseSchema,
  clarificationChoiceRequestSchema,
  clarificationChoiceResponseSchema,
  createConversationSchema,
  conversationListQuerySchema,
  sendMessageSchema,
  messageListQuerySchema,
  visitorSessionResponseSchema,
  createConversationResponseSchema,
  conversationListResponseSchema,
  conversationDetailResponseSchema,
  sendMessageResponseSchema,
  messageListResponseSchema,
  workflowRunResponseSchema,
  workflowRunsResponseSchema,
  runEventsQuerySchema,
  formDraftResponseSchema,
  resumeFormSchema,
  resumeRunResponseSchema,
} from '@gard/contracts';
import type { FormRepository, WorkflowRepository } from '../agent/ports.js';
import { createChatMessageRouter } from '../agent/chat-message-router.js';
import { streamEvents } from './run-stream.js';
import { traceMessage } from '../adapters/tracing.js';
import type { ConversationEventRepository } from '../repositories/conversation-events.js';
import {
  ConversationError,
  unauthenticated,
  type ConversationRepository,
} from '../repositories/conversation-repository.js';

export const VISITOR_COOKIE = 'gard_visitor';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
export type ConversationConfig = { sessionSecret: string; webOrigin: string };

export function readConversationConfig(env: NodeJS.ProcessEnv = process.env): ConversationConfig {
  const sessionSecret = env.SESSION_SECRET ?? '';
  const webOrigin = env.WEB_ORIGIN ?? 'http://127.0.0.1:5173';
  if (sessionSecret.length < 32) throw new Error('Chat configuration unavailable');
  const origin = new URL(webOrigin);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== webOrigin) {
    throw new Error('Chat configuration unavailable');
  }
  return { sessionSecret, webOrigin };
}

function isTrustedWebOrigin(requestOrigin: string | undefined, webOrigin: string) {
  if (requestOrigin === webOrigin) return true;
  const alias = new URL(webOrigin);
  if (alias.hostname === '127.0.0.1') alias.hostname = 'localhost';
  else if (alias.hostname === 'localhost') alias.hostname = '127.0.0.1';
  else return false;
  return requestOrigin === alias.origin;
}

export async function registerConversationRoutes(
  app: FastifyInstance,
  repository: ConversationRepository,
  clock: () => Date,
  config: () => ConversationConfig = readConversationConfig,
  workflows?: {
    repository: WorkflowRepository;
    events: ConversationEventRepository;
    idleMs: number;
    forms?: FormRepository;
    routeChatMessage?: ReturnType<typeof createChatMessageRouter>;
  },
) {
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.setErrorHandler((error, _request, reply) => {
    const candidate =
      error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : undefined;
    const status =
      candidate === 429
        ? 429
        : candidate === 400 || candidate === 413 || candidate === 415
          ? candidate
          : 500;
    return reply.status(status).send({
      error: {
        code: status === 429 ? 'RATE_LIMITED' : 'INVALID_REQUEST',
        message: status === 429 ? '请求过于频繁，请稍后重试。' : '请求无法处理。',
      },
    });
  });
  const hash = (token: string, secret: string) =>
    createHmac('sha256', secret).update(token).digest('hex');
  function digest(request: FastifyRequest, settings: ConversationConfig) {
    const token = request.cookies[VISITOR_COOKIE];
    return token && /^[A-Za-z0-9_-]{43}$/.test(token)
      ? hash(token, settings.sessionSecret)
      : undefined;
  }
  function requiredDigest(request: FastifyRequest, settings: ConversationConfig) {
    const value = digest(request, settings);
    if (!value) throw unauthenticated();
    return value;
  }
  function endpoint<T>(
    output: z.ZodType<T>,
    work: (
      request: FastifyRequest,
      reply: FastifyReply,
      settings: ConversationConfig,
      now: Date,
    ) => Promise<T>,
  ) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store');
      try {
        const settings = config();
        if (
          request.method === 'POST' &&
          !isTrustedWebOrigin(request.headers.origin, settings.webOrigin)
        ) {
          throw new ConversationError(403, 'ORIGIN_REJECTED', '请求来源不受信任。');
        }
        const result = await work(request, reply, settings, clock());
        const parsed = output.safeParse(result);
        if (!parsed.success)
          throw new ConversationError(500, 'INVALID_CONVERSATION_DATA', '会话数据暂不可用。');
        return parsed.data;
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply
            .status(400)
            .send({ error: { code: 'INVALID_REQUEST', message: '请求参数格式不正确。' } });
        if (error instanceof ConversationError)
          return reply
            .status(error.status)
            .send({ error: { code: error.code, message: error.message } });
        // Never log SQL, connection information, messages, or session tokens.
        request.log.warn({ conversationError: 'unavailable' }, 'Conversation request unavailable');
        return reply.status(503).send({
          error: {
            code: 'CONVERSATION_UNAVAILABLE',
            message: '会话服务暂不可用，请检查服务配置后重试。',
          },
        });
      }
    };
  }
  const id = (request: FastifyRequest) =>
    z.object({ id: conversationIdSchema }).strict().parse(request.params).id;
  const routeChatMessage = workflows?.routeChatMessage ?? createChatMessageRouter();
  app.post(
    '/api/visitor-session',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    endpoint(visitorSessionResponseSchema, async (request, reply, settings, now) => {
      z.object({}).strict().parse(request.body);
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(now.getTime() + SESSION_SECONDS * 1000);
      const session = await repository.establishSession(
        digest(request, settings),
        hash(token, settings.sessionSecret),
        now,
        expiresAt,
      );
      if (!session.reused) {
        reply.setCookie(VISITOR_COOKIE, token, {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: false,
          expires: expiresAt,
          maxAge: SESSION_SECONDS,
        });
        reply.status(201);
      }
      return { data: { expiresAt: session.expiresAt } };
    }),
  );
  app.post(
    '/api/conversations',
    endpoint(createConversationResponseSchema, async (request, reply, settings, now) => {
      const auth = requiredDigest(request, settings);
      const result = await repository.create(
        auth,
        createConversationSchema.parse(request.body),
        now,
      );
      reply.status(result.duplicate ? 200 : 201);
      return result;
    }),
  );
  app.get(
    '/api/conversations',
    endpoint(conversationListResponseSchema, async (request, _reply, settings, now) =>
      repository.list(
        requiredDigest(request, settings),
        conversationListQuerySchema.parse(request.query),
        now,
      ),
    ),
  );
  app.get(
    '/api/conversations/:id',
    endpoint(conversationDetailResponseSchema, async (request, _reply, settings, now) => ({
      data: await repository.detail(requiredDigest(request, settings), id(request), now),
    })),
  );
  app.post(
    '/api/conversations/:id/messages',
    endpoint(sendMessageResponseSchema, async (request, reply, settings, now) => {
      const digest = requiredDigest(request, settings);
      const conversationId = id(request);
      const input = sendMessageSchema.parse(request.body);
      const prepared = await repository.prepareChat?.(digest, conversationId, input, now);
      const result = prepared?.duplicate
        ? prepared.result
        : prepared
          ? await traceMessage(conversationId, async () => {
              const dispatch = prepared.draft
                ? await routeChatMessage(input.content, prepared.draft, request.signal)
                : undefined;
              return repository.send(digest, conversationId, input, now, dispatch);
            })
          : await repository.send(digest, conversationId, input, now);
      reply.status(result.duplicate ? 200 : result.processing === 'queued' ? 202 : 201);
      return result;
    }),
  );
  app.get(
    '/api/conversations/:id/messages',
    endpoint(messageListResponseSchema, async (request, _reply, settings, now) =>
      repository.history(
        requiredDigest(request, settings),
        id(request),
        messageListQuerySchema.parse(request.query),
        now,
      ),
    ),
  );
  if (workflows) {
    const runs = workflows.repository;
    const listChoices = runs.clarifications?.bind(runs);
    const selectChoice = runs.choose?.bind(runs);
    if (listChoices && selectChoice) {
      const path = '/api/conversations/:id/clarifications';
      app.get(
        path,
        endpoint(clarificationListResponseSchema, async (request, _reply, settings, now) => ({
          data: await listChoices(requiredDigest(request, settings), id(request), now),
        })),
      );
      app.post(
        path,
        endpoint(clarificationChoiceResponseSchema, async (request, reply, settings, now) => {
          const response = await selectChoice(
            requiredDigest(request, settings),
            id(request),
            clarificationChoiceRequestSchema.parse(request.body),
            now,
          );
          reply.status(202);
          return response;
        }),
      );
    }
    const forms = workflows.forms;
    const store = workflows.events;
    const idleMs = workflows.idleMs;
    if (forms) {
      app.get(
        '/api/runs/:id/form',
        endpoint(formDraftResponseSchema, async (request, _reply, settings, now) => ({
          data: await forms.draft(requiredDigest(request, settings), id(request), now),
        })),
      );
      app.post(
        '/api/runs/:id/resume',
        endpoint(resumeRunResponseSchema, async (request, reply, settings, now) => {
          const result = await forms.resume(
            requiredDigest(request, settings),
            id(request),
            resumeFormSchema.parse(request.body),
            now,
          );
          reply.status(result.duplicate ? 200 : 202);
          return result;
        }),
      );
    }
    const streams = new Set<() => void>();
    app.addHook('preClose', async () => {
      for (const close of streams) close();
    });
    app.get(
      '/api/conversations/:id/runs',
      endpoint(workflowRunsResponseSchema, async (request, _reply, settings, now) =>
        runs.snapshot(requiredDigest(request, settings), id(request), now),
      ),
    );
    app.get(
      '/api/runs/:id',
      endpoint(workflowRunResponseSchema, async (request, _reply, settings, now) => ({
        data: await runs.detail(requiredDigest(request, settings), id(request), now),
      })),
    );
    app.post(
      '/api/runs/:id/cancel',
      endpoint(workflowRunResponseSchema, async (request, _reply, settings, now) => {
        const { expectedFormSequence } = z
          .object({ expectedFormSequence: z.number().int().nonnegative().optional() })
          .strict()
          .parse(request.body);
        return {
          data: await runs.cancel(
            requiredDigest(request, settings),
            id(request),
            now,
            expectedFormSequence,
          ),
        };
      }),
    );
    const retryQuestion = runs.retryQuestion?.bind(runs);
    if (retryQuestion) {
      app.post(
        '/api/runs/:id/retry-question',
        endpoint(workflowRunResponseSchema, async (request, reply, settings, now) => {
          const { requestId, taskId } = z
            .object({
              requestId: z.uuid(),
              taskId: z
                .string()
                .regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/)
                .optional(),
            })
            .strict()
            .parse(request.body);
          const data = await retryQuestion(
            requiredDigest(request, settings),
            id(request),
            requestId,
            now,
            ...(taskId ? ([taskId] as const) : []),
          );
          if (data.status === 'queued' || data.status === 'running') reply.status(202);
          return { data };
        }),
      );
    }
    if (runs.retryForm) {
      const retryForm = runs.retryForm.bind(runs);
      app.post(
        '/api/runs/:id/retry-form',
        endpoint(workflowRunResponseSchema, async (request, reply, settings, now) => {
          const { requestId, expectedSequence } = z
            .object({
              requestId: z.uuid(),
              expectedSequence: z.number().int().nonnegative(),
            })
            .strict()
            .parse(request.body);
          const data = await retryForm(
            requiredDigest(request, settings),
            id(request),
            requestId,
            now,
            expectedSequence,
          );
          if (data.status === 'queued') reply.status(202);
          return { data };
        }),
      );
    }
    async function events(
      request: FastifyRequest,
      reply: FastifyReply,
      scope: 'conversation' | 'run',
    ) {
      reply.header('Cache-Control', 'no-store');
      try {
        const settings = config();
        const auth = requiredDigest(request, settings);
        // PostgreSQL UUID notifications use the canonical lowercase spelling.
        const target = id(request).toLowerCase();
        const query = runEventsQuerySchema.parse(request.query);
        const header = request.headers['last-event-id'];
        const after =
          header === undefined
            ? query.after
            : z.coerce.number().int().min(0).max(2147483647).parse(header);
        if (scope === 'conversation') {
          const initial = await store.read(auth, target, null, clock());
          if (after > initial.latestCursor)
            throw new ConversationError(400, 'INVALID_CURSOR', '事件游标超出范围。');
          return await streamEvents({
            reply,
            after,
            streams,
            clock,
            idleMs,
            subscribe: (wake) => store.subscribe(target, wake),
            read: (cursor) => store.read(auth, target, cursor, clock()),
            sequence: (event) => event.conversationSeq,
          });
        }
        const initial = await runs.events(auth, target, after, clock());
        if (after > initial.run.lastEventSequence)
          throw new ConversationError(400, 'INVALID_CURSOR', '事件游标超出范围。');
        const conversationId = initial.run.conversationId;
        const session = await store.read(auth, conversationId, null, clock());
        return await streamEvents({
          reply,
          after,
          streams,
          clock,
          idleMs: 0,
          subscribe: (wake) => store.subscribe(conversationId, wake),
          read: async (cursor) => {
            const { data, run } = await runs.events(auth, target, cursor, clock());
            return {
              data,
              latestCursor: run.lastEventSequence,
              active: run.status === 'queued' || run.status === 'running',
              expiresAt: session.expiresAt,
              lastActivityAt: new Date(run.updatedAt),
            };
          },
          sequence: (event) => event.seq,
        });
      } catch (error) {
        if (reply.sent) return;
        if (error instanceof z.ZodError)
          return reply
            .status(400)
            .send({ error: { code: 'INVALID_REQUEST', message: '请求参数格式不正确。' } });
        if (error instanceof ConversationError)
          return reply
            .status(error.status)
            .send({ error: { code: error.code, message: error.message } });
        return reply
          .status(503)
          .send({ error: { code: 'RUN_UNAVAILABLE', message: '运行状态暂不可用。' } });
      }
    }
    app.get('/api/conversations/:id/events', (request, reply) =>
      events(request, reply, 'conversation'),
    );
    app.get('/api/runs/:id/events', (request, reply) => events(request, reply, 'run'));
  }
}
