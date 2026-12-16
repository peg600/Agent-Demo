// Explicit comparison harness. Use loopback-only real retrieval, never the daily queue.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
const source = process.argv[2];
const daily = parseEnv(readFileSync(join(source, '.env'), 'utf8'));
const url = new URL('postgresql://gard_python_owner@127.0.0.1:55433/postgres');
url.password = parseEnv(
  readFileSync(join(root, '.local/migration.env'), 'utf8'),
).GARD_MIGRATION_PASSWORD;
const summaries = [];
for (const mode of ['legacy', 'single', 'supervisor']) {
  const env = {
    ...process.env,
    DATABASE_URL: url.href,
    CHECKPOINT_DATABASE_URL: url.href,
    WEB_ORIGIN: 'http://127.0.0.1:5174',
    GARD_LIVE_BENCH: '1',
    GARD_BENCH_REPEAT: '2',
    GARD_PYTHON_COMPARISON: '1',
    LANGFUSE_ENABLED: 'false',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
    DEEPSEEK_CHAT_MODEL: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash',
    DEEPSEEK_API_KEY: daily.DEEPSEEK_API_KEY,
    RAGFLOW_BASE_URL: 'http://127.0.0.1:8080',
    RAGFLOW_API_KEY: daily.RAGFLOW_API_KEY,
    RAGFLOW_DATASET_IDS: daily.RAGFLOW_DATASET_IDS,
    RERANK_MODE: 'cross_encoder',
    RERANK_BASE_URL: 'http://127.0.0.1:8082',
    KNOWLEDGE_SOURCES_PATH: join(source, 'knowledge/sources.local.json'),
  };
  const out = spawnSync(process.execPath, ['tests/integration/benchmark-run.mjs', mode], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 240000,
  });
  const line = out.stdout.split(/\r?\n/).find((s) => s.startsWith('benchmark-summary '));
  if (out.status !== 0 || !line) {
    console.error({
      mode,
      status: out.status,
      code: out.error?.code,
      frames: out.stderr
        .split('\n')
        .filter((s) => s.trim().startsWith('at '))
        .slice(0, 3),
    });
    process.exit(1);
  }
  const value = JSON.parse(line.slice('benchmark-summary '.length));
  console.log(mode, Object.keys(value));
  summaries.push(value);
  writeFileSync(
    join(root, '.local/report-history.json'),
    JSON.stringify(summaries, null, 2) + '\n',
  );
}
