// Keep bytes entirely in the approved local directory. No restore against a database.
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const dir = String.raw`G:\Agent-Demo\backups`;
assert.equal(realpathSync.native(dir).toLowerCase(), dir.toLowerCase());
const stamp = Date.now();
function pg(command, args, from, to) {
  const result = spawnSync('docker', ['exec', '-i', 'gard-local-postgres-1', command, ...args], {
    stdio: [from, to, 'pipe'],
    timeout: 60000,
    windowsHide: true,
  });
  if (result.status !== 0)
    throw Error(command + ' failed. Check the old database and local backup space.');
  return result.stdout;
}
function save(file, options) {
  const fd = openSync(file, 'wx', 0o600);
  try {
    pg('pg_dump', ['--username=gard_dev', '--dbname=gard_agent', ...options], 'ignore', fd);
  } finally {
    closeSync(fd);
  }
  assert.ok(statSync(file).size > 1000);
}
const archive = join(dir, 'gard_agent_pre040_' + stamp + '.dump');
save(join(dir, 'gard_agent_schema_0014_' + stamp + '.sql'), ['--schema-only', '--no-owner']);
save(archive, ['--format=custom']);
function check(args, output) {
  const fd = openSync(archive, 'r');
  try {
    return pg('pg_restore', args, fd, output);
  } finally {
    closeSync(fd);
  }
}
const list = check(['--list'], 'pipe').toString('utf8');
for (const table of [
  'app.workflow_runs',
  'app.auction_events',
  'app.auctions',
  'app.release_heads',
  'app.release_versions',
  'app.consultations',
  'workflow.checkpoints',
]) {
  assert.ok(list.includes('TABLE DATA ' + table.replace('.', ' ') + ' '), 'Missing ' + table);
}
check(['--exit-on-error', '--file=/dev/null'], 'ignore');
console.log('Backup verified (schema, TOC, full stream)', stamp, statSync(archive).size);
