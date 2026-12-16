import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
// One daily credential scoped to exactly one read alias. Never change the old role.
export function dailyReader() {
  const path = new URL('../.local/daily-lots.key', import.meta.url);
  if (!existsSync(path)) writeFileSync(path, issue('daily'), { flag: 'wx', mode: 0o600 });
  const key = readFileSync(path, 'utf8').trim();
  if (!key) throw Error('Missing daily alias reader');
  return key;
}
export function temporaryReader(db, { probe = false } = {}) {
  if (db === 'daily' && !probe) throw Error('Use the dedicated daily reader');
  return issue(db, probe ? '5m' : '8h');
}
function issue(db, expiration) {
  if (!['integration', 'ingestion', 'rehearsal', 'daily'].includes(db))
    throw Error('Unsupported database');
  const alias = (db === 'ingestion' ? 'gard_python' : 'gard_python_' + db) + '_lots_read';
  const body = {
    name: expiration ? 'gard-python-local-reader' : 'gard-python-daily-reader',
    expiration,
    role_descriptors: {
      python_reader: { cluster: [], indices: [{ names: [alias], privileges: ['read'] }] },
    },
  };
  const response = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      'gard-local-es01-1',
      'sh',
      '-c',
      'exec curl -q --noproxy "*" --silent --fail -u "elastic:$ELASTIC_PASSWORD" -H "Content-Type: application/json" --data-binary @- http://127.0.0.1:9200/_security/api_key',
    ],
    { input: JSON.stringify(body), encoding: 'utf8', windowsHide: true, timeout: 10000 },
  );
  if (response.status !== 0) throw Error('Cannot create restricted Python test alias reader');
  const { encoded } = JSON.parse(response.stdout);
  if (!encoded) throw Error('Missing temporary key');
  return encoded;
}
