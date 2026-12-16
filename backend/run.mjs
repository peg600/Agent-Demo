// Docker Desktop runner for M1. Mount only this checkout's code and target secret.
// Daily credentials are sent via stdin to a one-off probe, never in argv, layers or env.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const [task, daily, destination = 'migration'] = process.argv.slice(2);
assert.ok(['migration', 'daily'].includes(destination));
const isDaily = destination === 'daily';
if (isDaily) assert.ok(['schema', 'checkpoints', 'ready', 'import', 'verify'].includes(task));
const scripts = new Map([
  ['reference', ['-m', 'gard.migration', 'reference']],
  ['schema', ['-m', 'alembic', 'upgrade', 'head']],
  ['checkpoints', ['-m', 'gard.migration', 'checkpoints']],
  ['ready', ['-m', 'gard.migration', 'ready']],
  ['import', ['-m', 'gard.migration', 'import']],
  ['verify', ['-m', 'gard.migration', 'verify']],
  [
    'test',
    [
      '-m',
      'pytest',
      '-q',
      '-p',
      'no:cacheprovider',
      'tests/test_database.py',
      'tests/test_compatibility.py',
    ],
  ],
]);
assert.ok(scripts.has(task), 'Unknown migration step');
const network = ['--network', isDaily ? 'gard-daily-db_default' : 'gard-python_default'];
const credentials = {};
if (task === 'import' || task === 'verify') {
  assert.ok(daily && resolve(daily) !== resolve(root), 'Supply the original Node checkout');
  const manifest = JSON.parse(readFileSync(join(root, 'backend/baseline/manifest.json')));
  const hash = (file) => {
    const data = readFileSync(file);
    // The older Windows checkout has CRLF in knowledge/README.md. Never normalize corpus bytes.
    return createHash('sha256')
      .update(file.endsWith('.md') ? data.toString('utf8').replaceAll('\r\n', '\n') : data)
      .digest('hex');
  };
  for (const [file, expected] of Object.entries(manifest.assets)) {
    assert.equal(hash(join(root, file)), expected, file);
    assert.equal(hash(join(daily, file)), expected, file);
  }
  assert.equal(hash(join(daily, '.local/task033-lots.json')), manifest.localOriginalSha256);
  const env = parseEnv(readFileSync(join(daily, '.env'), 'utf8'));
  credentials.database = env.DATABASE_URL;
  network.push('--network', 'gard-local_default');
  if (task === 'verify') {
    network.push('--network', 'gard-local_ragflow');
    const reader = parseEnv(readFileSync(join(daily, '.local/lot-reader.env'), 'utf8'));
    credentials.esUser = reader.LOT_ES_USER;
    credentials.esPassword = reader.LOT_ES_PASSWORD;
    credentials.rag = env.RAGFLOW_API_KEY;
  }
}
const mount = (relative, into) => [
  '--mount',
  'type=bind,readonly,source=' + join(root, relative) + ',target=' + into,
];
const result = spawnSync(
  'docker',
  [
    'run',
    '--pull=never',
    '--rm',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=65534:65534',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    ...network,
    ...mount('backend', '/project/backend'),
    ...(isDaily ? ['-e', 'GARD_DAILY=1'] : []),
    ...mount(
      isDaily ? '.local/daily.env' : '.local/migration.env',
      '/project/.local/migration.env',
    ),
    ...mount('.local/linux-packages', '/opt/deps'),
    '-w',
    '/project/backend',
    '-e',
    'PYTHONPATH=/project/backend/src:/opt/deps',
    '-e',
    'GARD_MIGRATION_CONTAINER=1',
    '-i',
    'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26',
    'python',
    '-B',
    ...scripts.get(task),
  ],
  {
    stdio: ['pipe', 'inherit', 'inherit'],
    input: JSON.stringify(credentials),
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
