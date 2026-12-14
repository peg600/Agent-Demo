// Local Docker Desktop only. Never give the online Worker the ES administrator secret.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';

const file = '.local/lot-reader.env';
const account = 'gard_lots_reader';
const role = 'gard_lots_search';
function docker(args, input) {
  return execFileSync('docker', args, {
    input,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function call(method, path, body) {
  const result = docker(
    [
      'compose',
      '-p',
      'gard-local',
      '-f',
      'compose.yaml',
      'exec',
      '-T',
      'es01',
      'sh',
      '-c',
      'exec curl -q --noproxy "*" -sS -u "elastic:$ELASTIC_PASSWORD" "$@"',
      'curl',
      '-X',
      method,
      '-w',
      '\\n%{http_code}',
      ...(body ? ['-H', 'Content-Type: application/json', '--data-binary', '@-'] : []),
      'http://localhost:9200/_security/' + path,
    ],
    body ? JSON.stringify(body) : undefined,
  );
  const status = Number(result.slice(-3));
  if (status === 404 && method === 'GET') return null;
  if (status !== 200) throw Error('Unexpected ES status ' + status);
  return JSON.parse(result.slice(0, -3));
}
function setup() {
  if (
    process.env.DOCKER_HOST ||
    !/^(npipe|unix):\/\//.test(
      docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']),
    )
  )
    throw Error('Expected local Docker');
  const existing = call('GET', 'user/' + account);
  const access = call('GET', 'role/' + role);
  if (existing || access) {
    const policy = access?.[role];
    const user = existing?.[account];
    if (
      !policy ||
      !user ||
      user.enabled !== true ||
      !existsSync(file) ||
      user.roles.length !== 1 ||
      user.roles[0] !== role ||
      policy.cluster.length ||
      policy.run_as.length ||
      policy.applications.length ||
      policy.indices.length !== 1 ||
      policy.indices[0].names.join() !== 'auction_lots_read' ||
      policy.indices[0].privileges.join() !== 'read' ||
      !readFileSync(file, 'utf8').includes('LOT_ES_USER=' + account + '\n')
    )
      throw Error('Existing local setup differs. No credentials were overwritten.');
    return;
  }
  if (existsSync(file)) throw Error('Local credential file exists');
  mkdirSync('.local', { recursive: true });
  const password = randomBytes(36).toString('base64url');
  call('PUT', 'role/' + role, {
    indices: [{ names: ['auction_lots_read'], privileges: ['read'] }],
  });
  call('PUT', 'user/' + account, { password, roles: [role] });
  writeFileSync(
    file,
    'LOT_ES_USER=' + account + '\nLOT_ES_PASSWORD=' + password + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
try {
  setup();
  console.log('Local catalogue reader configured.');
} catch {
  console.error(
    'Catalogue reader setup failed. Check local ES, its reader role, and .local/lot-reader.env.',
  );
  process.exitCode = 1;
}
