// Host-side broker. Only typed Docling calls and operations on the Python staging index.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, lstatSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { temporaryReader } from './reader.mjs';
import { respond } from './docling/bridge.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [original, db, cmd, ...args] = process.argv.slice(2);
if (
  !original ||
  resolve(original) === resolve(root) ||
  !['ingestion', 'integration', 'rehearsal', 'daily'].includes(db)
)
  throw Error('Provide Node checkout and isolated database');
const isDaily = db === 'daily';
const service = 'gard-local-es01-1';
const prefix = db === 'ingestion' ? 'gard_python' : 'gard_python_' + db;
const index = prefix + '_lots_stage_v1';
const alias = prefix + '_lots_read';
function request(method, suffix, body) {
  const r = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      service,
      'sh',
      '-c',
      'exec curl -q -u "elastic:$ELASTIC_PASSWORD" "$@"',
      'curl',
      '--noproxy',
      '*',
      '-sS',
      '--max-time',
      '20',
      '-X',
      method,
      '-w',
      '\\n%{http_code}',
      ...(body ? ['-H', 'Content-Type: application/json', '--data-binary', '@-'] : []),
      'http://127.0.0.1:9200/' + index + suffix,
    ],
    {
      input: body ? JSON.stringify(body) : '',
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      timeout: 26000,
    },
  );
  if (r.status !== 0) throw Error('ES unavailable');
  const status = Number(r.stdout.slice(-3));
  const value = JSON.parse(r.stdout.slice(0, -3));
  if (
    status === 404 &&
    (value.found === false ||
      value.result === 'not_found' ||
      value.error?.type === 'index_not_found_exception')
  )
    return null;
  if (status === 409 && method === 'PUT' && suffix.startsWith('/_create/')) return false;
  if (status >= 300) throw Error('ES refused ' + method + ' ' + status);
  return value;
}
function initialize() {
  const current = request('GET', '/_alias');
  if (current) {
    const data = current[index];
    if (
      !data ||
      Object.keys(current).length !== 1 ||
      !Object.hasOwn(data.aliases, alias) ||
      request('GET', '/_mapping')?.[index]?.mappings?._meta?.owner !== 'gard-python'
    )
      throw Error('Unexpected index owner');
    return;
  }
  const terms = { type: 'keyword' };
  const mappings = {
    dynamic: 'strict',
    _meta: { owner: 'gard-python' },
    properties: {
      eventId: terms,
      sessionId: terms,
      lotId: terms,
      itemCode: { type: 'long' },
      title: { type: 'text', fields: { exact: terms } },
      artistName: terms,
      creationYear: { type: 'integer' },
      sourceUrl: { type: 'keyword', index: false },
      passages: { type: 'object', enabled: false },
      extraction: { type: 'object', enabled: false },
      catalogueText: { type: 'text' },
      contentHash: terms,
      recordVersion: terms,
      embeddingModel: terms,
      embeddingKey: terms,
      vector: { type: 'dense_vector', dims: 1024, index: false },
    },
  };
  request('PUT', '', { settings: { number_of_replicas: 0 }, mappings, aliases: { [alias]: {} } });
}
function es({ action, id, key, item }) {
  if (action === 'cached' && /^[a-f0-9]{64}$/.test(key))
    return request('POST', '/_search', { size: 1, query: { term: { embeddingKey: key } } });
  if (typeof id !== 'string' || !/^\d{1,30}-[a-f0-9]{64}$/.test(id))
    throw Error('Invalid identifier');
  if (action === 'get') return request('GET', '/_doc/' + id) ?? { found: false };
  if (action === 'put' && id === item.lotId + '-' + item.recordVersion)
    return request('PUT', '/_create/' + id + '?refresh=wait_for', item);
  if (action === 'remove' && cmd === 'cleanup')
    return request('DELETE', '/_doc/' + id + '?refresh=wait_for') ?? true;
  throw Error('Denied');
}
const inputDir = isDaily ? '.local/daily-inbox' : '.local/inbox';
const inbox = join(root, inputDir);
mkdirSync(inbox, { recursive: true });
if (!lstatSync(inbox).isDirectory()) throw Error('Invalid inbox');
if (cmd === 'pause' || cmd === 'resume') {
  const marker = join(inbox, '.pause-gard_python_' + db);
  const previous = lstatSync(marker, { throwIfNoEntry: false });
  if (
    lstatSync(inbox).isSymbolicLink() ||
    (previous && (!previous.isFile() || previous.nlink !== 1))
  )
    throw Error('Invalid pause marker');
  writeFileSync(marker, cmd === 'pause' ? 'paused' : 'running');
  console.log(JSON.stringify({ database: db, paused: cmd === 'pause' }));
} else if (cmd === 'init-es') {
  initialize();
  console.log('Private Python index ready');
} else {
  if (['work', 'daemon', 'publish', 'cleanup'].includes(cmd)) initialize();
  const daily = parseEnv(readFileSync(join(original, '.env'), 'utf8'));
  const secrets = { DEEPSEEK_CHAT_MODEL: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash' };
  if (cmd === 'publish') secrets.PYTHON_ES_API_KEY = temporaryReader(db, { probe: true });
  if (['work', 'daemon', 'publish', 'cleanup', 'probe'].includes(cmd)) {
    for (const key of [
      'DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL',
      'DEEPSEEK_CHAT_MODEL',
      'RAGFLOW_API_KEY',
      'RAGFLOW_DATASET_IDS',
    ]) {
      if (daily[key]) secrets[key] = daily[key];
    }
  }
  const mount = (file, target) => [
    '--mount',
    'type=bind,readonly,source=' + join(root, file) + ',target=' + target,
  ];
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--log-driver=none',
      '-i',
      '--pull=never',
      '--read-only',
      '--cap-drop=ALL',
      '--user=65534:65534',
      '--security-opt=no-new-privileges',
      '--tmpfs',
      '/tmp:size=64m,noexec,nosuid',
      '--network',
      isDaily ? 'gard-daily-db_default' : 'gard-python_default',
      ...(isDaily ? ['-e', 'GARD_DAILY=1'] : []),
      ...(secrets.RAGFLOW_API_KEY ? ['--network', 'gard-local_ragflow'] : []),
      ...mount('backend', '/project/backend'),
      ...mount('.local/linux-packages', '/opt/deps'),
      ...mount(
        isDaily ? '.local/daily.env' : '.local/migration.env',
        '/project/.local/migration.env',
      ),
      ...mount(inputDir, '/input'),
      '-w',
      '/project/backend',
      '-e',
      'PYTHONPATH=/project/backend/src:/opt/deps',
      '-e',
      'GARD_MIGRATION_CONTAINER=1',
      '-e',
      'GARD_DOCLING_BRIDGE=1',
      '-e',
      'GARD_DATABASE=gard_python_' + db,
      'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26',
      'python',
      '-B',
      '-m',
      'gard.ingestion.cli',
      cmd,
      ...args,
    ],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify(secrets) + '\n');
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    try {
      const data = JSON.parse(line);
      if (data.op === 'es')
        child.stdin.write(JSON.stringify({ ok: true, result: es(data) }) + '\n');
      else if (['parse', 'ocr'].includes(data.op)) child.stdin.write(respond(line) + '\n');
      else if (data.op === 'report') console.log(JSON.stringify(data.value));
      else throw Error('Unknown offline operation');
    } catch {
      child.stdin.write('{"ok":false,"error":"REQUEST_FAILED"}\n');
    }
  });
  child.on('close', (code) => {
    process.exitCode = code ?? 1;
  });
}
