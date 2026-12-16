import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
const daily = parseEnv(readFileSync(join(process.argv[2], '.env'), 'utf8'));
const result = spawnSync(
  'docker',
  [
    'run',
    '--rm',
    '--pull=never',
    '--read-only',
    '--log-driver=none',
    '-i',
    '--user=65534:65534',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--tmpfs',
    '/tmp:size=64m',
    '--mount',
    'type=bind,readonly,source=' + join(root, 'backend') + ',target=/project/backend',
    '--mount',
    'type=bind,readonly,source=' + join(root, '.local/linux-packages') + ',target=/opt/deps',
    '-w',
    '/project/backend',
    '-e',
    'PYTHONPATH=/project/backend/src:/opt/deps',
    'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26',
    'python',
    '-B',
    process.argv[3] === '--plan-cost' ? 'acceptance/plan_cost.py' : 'acceptance/model.py',
  ],
  {
    windowsHide: true,
    stdio: ['pipe', 'inherit', 'inherit'],
    input:
      JSON.stringify({
        DEEPSEEK_CHAT_MODEL: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash',
        DEEPSEEK_API_KEY: daily.DEEPSEEK_API_KEY,
      }) + '\n',
  },
);
process.exitCode = result.status ?? 1;
