import { spawnSync } from 'node:child_process';
// The existing role is read-only on the original alias. Do not broaden it.
export function temporaryReader(db, { probe = false } = {}) {
  if (!['integration', 'ingestion', 'rehearsal'].includes(db)) throw Error('Unsupported database');
  const alias = (db === 'ingestion' ? 'gard_python' : 'gard_python_' + db) + '_lots_read';
  const body = {
    name: 'gard-python-local-reader',
    expiration: probe ? '5m' : '8h',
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
