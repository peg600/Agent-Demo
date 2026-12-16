// Compose receives only the listed credentials. Never load the daily compose project.
import { temporaryReader } from './reader.mjs';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

const [command, original, db = 'integration'] = process.argv.slice(2);
const root = fileURLToPath(new URL('../', import.meta.url));
const actions = new Map([
  ['up', ['up', '--force-recreate', '--wait', '--pull', 'never', '--scale', 'worker=2']],
  ['restart', ['up', '--force-recreate', '--wait', '--pull', 'never', '--scale', 'worker=2']],
  ['status', ['ps']],
  ['stop', ['stop', 'api', 'worker']],
]);
if (
  !actions.has(command) ||
  !['integration', 'rehearsal'].includes(db) ||
  !original ||
  resolve(root) === resolve(original)
)
  throw new Error('Use up, restart, status or stop with the separate Node checkout');
const read = (file) => parseEnv(readFileSync(file, 'utf8'));
const daily = read(join(original, '.env'));
const reader = read(join(original, '.local/lot-reader.env'));
const local = read(join(root, '.local/migration.env'));
const env = {
  ...process.env,
  KNOWLEDGE_FAQ_PATH:
    process.env.GARD_PYTHON_FAQ === '1' ? '/project/knowledge/reviewed-faq.json' : '',
  GARD_TRACE_PUBLIC: process.env.GARD_PYTHON_TRACE_PUBLIC || ' ',
  GARD_TRACE_SECRET: process.env.GARD_PYTHON_TRACE_SECRET || ' ',
  GARD_DATABASE: 'gard_python_' + db,
  GARD_SESSION_SECRET: createHmac('sha256', local.GARD_MIGRATION_PASSWORD)
    .update('visitor:' + db)
    .digest('hex'),
  DEEPSEEK_BASE_URL: daily.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
  DEEPSEEK_CHAT_MODEL: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash',
};
for (const key of ['LOT_ES_USER', 'LOT_ES_PASSWORD', 'DEEPSEEK_API_KEY', 'RAGFLOW_API_KEY']) {
  const value = key.startsWith('LOT_') ? reader[key] : daily[key];
  if (!value) throw new Error('Missing ' + key);
  env[key] = value;
}
env.PYTHON_ES_API_KEY = ['up', 'restart'].includes(command) ? temporaryReader(db) : 'unused';
const result = spawnSync(
  'docker',
  [
    'compose',
    '-p',
    'gard-python-app',
    '-f',
    'backend/compose.app.yaml',
    ...(env.GARD_USE_IMAGE === '1' ? ['-f', 'backend/compose.image.yaml'] : []),
    ...actions.get(command),
  ],
  { cwd: root, env, stdio: 'inherit' },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
