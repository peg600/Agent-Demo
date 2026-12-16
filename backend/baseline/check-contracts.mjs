// From the root, after pnpm build and the locked Linux Python install.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as contracts from '../../packages/contracts/dist/index.js';
import { orderedTasks, orderedFormTasks } from '../../apps/api/dist/agent/planner.js';
import { domainAnswerSchema } from '../../apps/api/dist/agent/protocol.js';

const backend = fileURLToPath(new URL('../', import.meta.url));
const deps = fileURLToPath(new URL('../../.local/linux-packages', import.meta.url));
// No network, credentials or previous database state are needed.
const samples = JSON.parse(
  execFileSync(
    'docker',
    [
      'run',
      '--pull=never',
      '--rm',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--network=none',
      '--user=65534:65534',
      '--tmpfs',
      '/tmp:rw,nosuid,size=64m',
      '--mount',
      'type=bind,readonly,source=' + backend + ',target=/project/backend',
      '--mount',
      'type=bind,readonly,source=' + deps + ',target=/opt/deps',
      '-e',
      'PYTHONPATH=/project/backend/src:/opt/deps',
      '-w',
      '/project/backend',
      'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26',
      'python',
      '-B',
      'tests/test_contracts.py',
    ],
    { encoding: 'utf8' },
  ),
);

const validated = new Set();
for (const [name, payload] of samples) {
  if (name === 'ReadPlan' || name === 'StandardPlan') {
    const parse = name === 'ReadPlan' ? orderedTasks : orderedFormTasks;
    assert.deepEqual(parse(payload, 5, 'generated'), payload.tasks);
  } else {
    const key = name[0].toLowerCase() + name.slice(1) + 'Schema';
    const schema = name === 'DomainAnswer' ? domainAnswerSchema : contracts[key];
    assert.ok(schema, 'No matching Node schema for ' + name);
    assert.deepEqual(schema.parse(payload), payload, name);
  }
  validated.add(name);
}
for (const required of [
  'RunEvent',
  'ConversationEvent',
  'DomainAnswer',
  'ReadPlan',
  'StandardPlan',
  'ResumeForm',
  'SendMessageResponse',
]) {
  assert.ok(validated.has(required), 'Missing sample for ' + required);
}
console.log('Zod verified', samples.length, 'Python payloads across', validated.size, 'contracts');
