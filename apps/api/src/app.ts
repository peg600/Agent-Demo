import Fastify from 'fastify';
import { z } from 'zod';
import {
  liveHealthSchema,
  readyHealthSchema,
  type LiveHealth,
  type ReadyHealth,
} from '@gard/contracts';
import {
  createAuctionRepository,
  type AuctionRepository,
} from './repositories/auction-repository.js';
import { registerAuctionRoutes } from './routes/auctions.js';
import {
  createConversationRepository,
  type ConversationRepository,
} from './repositories/conversation-repository.js';
import { registerConversationRoutes, type ConversationConfig } from './routes/conversations.js';
import { createWorkflowRepository } from './repositories/workflow-repository.js';
import {
  createConversationEventRepository,
  type ConversationEventRepository,
} from './repositories/conversation-events.js';
import type { FormRepository, WorkflowRepository } from './agent/ports.js';
import { createFormRepository } from './repositories/form-repository.js';
import { shutdownTracing } from './adapters/tracing.js';
import type { createChatMessageRouter } from './agent/chat-message-router.js';
import { createReadiness } from './readiness.js';

export function buildApp(
  logLevel = 'info',
  options: {
    auctionRepository?: AuctionRepository;
    conversationRepository?: ConversationRepository;
    conversationConfig?: () => ConversationConfig;
    workflowRepository?: WorkflowRepository;
    conversationEventRepository?: ConversationEventRepository;
    conversationStreamIdleMs?: number;
    formRepository?: FormRepository;
    routeChatMessage?: ReturnType<typeof createChatMessageRouter>;
    readiness?: ReturnType<typeof createReadiness>;
    clock?: () => Date;
  } = {},
) {
  const app = Fastify({
    logger: {
      level: logLevel,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    },
  });

  app.get<{ Reply: LiveHealth }>(
    '/health/live',
    { schema: { response: { 200: z.toJSONSchema(liveHealthSchema, { target: 'draft-7' }) } } },
    async () => ({ status: 'ok', service: 'gard-api' }),
  );

  const readiness = options.readiness ?? createReadiness();
  const readinessResponse = z.toJSONSchema(readyHealthSchema, { target: 'draft-7' });
  app.get<{ Reply: ReadyHealth }>(
    '/health/ready',
    { schema: { response: { 200: readinessResponse, 503: readinessResponse } } },
    async (_request, reply) => {
      const health = await readiness.check();
      return reply
        .header('cache-control', 'no-store')
        .code(health.status === 'ready' ? 200 : 503)
        .send(health);
    },
  );
  app.addHook('onClose', () => readiness.close());

  const repository = options.auctionRepository ?? createAuctionRepository();
  registerAuctionRoutes(app, repository, options.clock ?? (() => new Date()));
  app.addHook('onClose', () => repository.close());
  const conversationRepository = options.conversationRepository ?? createConversationRepository();
  const workflowRepository = options.workflowRepository ?? createWorkflowRepository();
  const conversationEvents =
    options.conversationEventRepository ?? createConversationEventRepository();
  const forms = options.formRepository ?? createFormRepository();
  app.register(async (scope) => {
    await registerConversationRoutes(
      scope,
      conversationRepository,
      options.clock ?? (() => new Date()),
      options.conversationConfig,
      {
        repository: workflowRepository,
        events: conversationEvents,
        idleMs: options.conversationStreamIdleMs ?? 120_000,
        forms,
        ...(options.routeChatMessage && { routeChatMessage: options.routeChatMessage }),
      },
    );
  });
  app.addHook('onClose', () => conversationRepository.close());
  app.addHook('onClose', async () => {
    await workflowRepository.close();
    await conversationEvents.close();
    await forms.close();
    await shutdownTracing();
  });

  return app;
}
