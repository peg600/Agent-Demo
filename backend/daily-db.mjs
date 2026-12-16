// Boot only the private daily PostgreSQL volume. No old connection, SQL or host port.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const local = new URL('../.local/', import.meta.url);
const config = new URL('daily.env', local);
mkdirSync(local, { recursive: true });
const storage = String.raw`G:\Agent-Demo\data\postgres-python-daily`;
const originalData = String.raw`G:\Agent-Demo\data`;
if (realpathSync.native(originalData).toLowerCase() !== originalData.toLowerCase())
  throw Error('Unexpected original data directory');
if (!existsSync(storage)) mkdirSync(storage);
if (realpathSync.native(storage).toLowerCase() !== storage.toLowerCase())
  throw Error('Unexpected bind directory');
const initialized = existsSync(join(storage, '19/docker/PG_VERSION'));
if (!initialized && (readdirSync(storage).length || existsSync(config)))
  throw Error('Check the existing daily database before starting with empty storage');
if (!existsSync(config)) {
  if (initialized) throw Error('Recover the existing daily secret first');
  const volumes = execFileSync('docker', ['volume', 'ls', '--format', '{{.Name}}'], {
    encoding: 'utf8',
  });
  if (volumes.split(/\r?\n/).includes('gard-daily-db_daily-pg'))
    throw Error('Recover the existing daily secret first');
  writeFileSync(config, 'GARD_MIGRATION_PASSWORD=' + randomBytes(32).toString('hex') + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
}
const env = { ...process.env };
delete env.GARD_MIGRATION_PASSWORD;
execFileSync(
  'docker',
  [
    'compose',
    '--env-file',
    '.local/daily.env',
    '-p',
    'gard-daily-db',
    '-f',
    'backend/compose.daily-db.yaml',
    'up',
    '-d',
    '--wait',
    '--pull',
    'never',
    'postgres',
  ],
  { cwd, env, stdio: 'inherit', windowsHide: true },
);
