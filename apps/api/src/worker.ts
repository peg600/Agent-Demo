import { shutdownTracing } from './adapters/tracing.js';
import { createAgentEngine } from './agent/engine.js';
import { createWorkflowWorker } from './agent/worker.js';
import { loadRootEnv, readWorkerConfig } from './config.js';
import { createAuctionRepository } from './repositories/auction-repository.js';
import { createFormRepository } from './repositories/form-repository.js';
import { createWorkflowRepository } from './repositories/workflow-repository.js';

loadRootEnv();
const { concurrency } = readWorkerConfig();
const auctions = createAuctionRepository();
const workflows = createWorkflowRepository();
const forms = createFormRepository();
const engine = createAgentEngine(auctions, concurrency);
const worker = createWorkflowWorker(workflows, engine, {
  forms,
  concurrency,
  report: () => console.warn('Workflow scheduler unavailable'),
});

async function shutdown() {
  process.off('SIGTERM', shutdown);
  process.off('SIGINT', shutdown);
  try {
    await worker.stop();
    await Promise.all([engine.close(), forms.close(), workflows.close(), auctions.close()]);
    await shutdownTracing();
  } catch {
    console.error('Workflow worker shutdown failed');
    process.exitCode = 1;
  }
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
worker.start();
