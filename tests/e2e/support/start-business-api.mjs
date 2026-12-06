import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  createBusinessProvider,
  fixtureDeepSeekKey,
  fixtureModel,
  fixtureRagflowKey,
} from './business-provider.mjs';

const api = new URL('../../../apps/api/', import.meta.url);
const { Pool } = createRequire(new URL('package.json', api))('pg');
const provider = createBusinessProvider();

function isolatedDatabase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Use a fresh loopback database named gard_e2e_<suffix>.');
  }
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/gard_e2e_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error('Use a fresh loopback database named gard_e2e_<suffix>.');
  }
  return url.href;
}

function launch(args, env) {
  return spawn(process.execPath, args, { cwd: fileURLToPath(api), env, stdio: 'inherit' });
}

async function setup(args, env, name) {
  const [code] = await once(launch(args, env), 'exit');
  if (code !== 0) throw new Error(`Business test setup failed at ${name}.`);
}

const databaseUrl = isolatedDatabase(process.env.GARD_E2E_DATABASE_URL);
const env = {
  ...process.env,
  DATABASE_URL: databaseUrl,
  CHECKPOINT_DATABASE_URL: databaseUrl,
  DEEPSEEK_API_KEY: fixtureDeepSeekKey,
  DEEPSEEK_BASE_URL: 'http://127.0.0.1:3102',
  DEEPSEEK_CHAT_MODEL: fixtureModel,
  RAGFLOW_BASE_URL: 'http://127.0.0.1:3102',
  RAGFLOW_API_KEY: fixtureRagflowKey,
  RAGFLOW_DATASET_IDS: 'e2e-deposit-dataset',
  KNOWLEDGE_SOURCES_PATH: fileURLToPath(new URL('knowledge-sources.json', import.meta.url)),
  KNOWLEDGE_FAQ_PATH: fileURLToPath(new URL('reviewed-faq.json', import.meta.url)),
  RERANK_MODE: 'cross_encoder',
  RERANK_BASE_URL: 'http://127.0.0.1:3102',
  SESSION_SECRET: 'gard-e2e-fixture-secret-only-for-this-business-test',
  LANGFUSE_ENABLED: 'false',
  LOG_LEVEL: 'warn',
};
const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 3000 });
pool.on('error', () => {});
let guard;
try {
  guard = await pool.connect();
  guard.on('error', () => {});
  const {
    rows: [state],
  } = await guard.query(
    "SELECT pg_try_advisory_lock(2061127, 12) AS locked, to_regnamespace('app') IS NULL AND to_regnamespace('workflow') IS NULL AND to_regnamespace('drizzle') IS NULL AS empty",
  );
  if (!state?.locked || !state.empty)
    throw new Error('Business tests require an unused and empty gard_e2e_ database.');
  await setup(['node_modules/drizzle-kit/bin.cjs', 'migrate'], env, 'business migrations');
  await setup(['--import', 'tsx', 'src/db/setup-checkpoints.ts'], env, 'checkpoints');
  await setup(['--import', 'tsx', 'src/db/seed.ts'], env, 'demo catalogue');
} finally {
  guard?.release(true);
  await pool.end();
}

try {
  provider.listen(3102, '127.0.0.1');
  await once(provider, 'listening');
  const app = launch(['--import', 'tsx', 'src/server.ts'], env);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.kill(signal));
  const [code] = await once(app, 'exit');
  process.exitCode = code ?? 1;
} finally {
  provider.closeAllConnections();
  provider.close();
}
