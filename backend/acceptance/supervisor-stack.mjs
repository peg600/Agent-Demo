// Fixed local test networks, disposable databases, never the daily or integration queues.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [action, original] = process.argv.slice(2);
const arms = ['a', 'b'];
const db = 'gard_python_integration';
const owner = 'gard_python_owner';
const base = 'gard-python:daily-040';

function docker(args, { input, env, stream = false } = {}) {
  const r = spawnSync('docker', args, {
    cwd: root,
    input,
    env,
    windowsHide: true,
    timeout: 150000,
    stdio: ['pipe', stream ? 'inherit' : 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  // Never forward env, SQL, model contents or credentials on an error.
  if (r.status !== 0)
    throw Error(
      'Docker ' +
        args[0] +
        ' failed: ' +
        (r.error?.code ?? r.status) +
        ' ' +
        (args[0] === 'compose' ? r.stderr.toString().split('\n').slice(-4).join(' ') : ''),
    );
  return r.stdout?.toString().trim();
}
function psql(arm, query, database = db) {
  return docker(
    [
      'exec',
      '-i',
      'gard-ab-' + arm + '-postgres-1',
      'psql',
      '-XqAt',
      '-1',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      owner,
      '-d',
      database,
      '-f',
      '-',
    ],
    { input: query },
  );
}
const tables = [
  'app.auction_events',
  'app.auctions',
  'app.release_heads',
  'app.release_versions',
  'public.alembic_version',
  'workflow.checkpoint_migrations',
];
function snapshot() {
  // Only M1, allowlisted data and empty structure. Never clone any runtime data.
  function dump(flags) {
    return docker([
      'exec',
      'gard-python-postgres-1',
      'pg_dump',
      '-U',
      owner,
      '-d',
      'gard_python',
      '--no-owner',
      '--no-privileges',
      ...flags,
    ]);
  }
  return (
    [
      dump(['--section=pre-data']),
      dump(['--data-only', ...tables.flatMap((t) => ['--table', t])]),
      dump(['--section=post-data']),
    ].join('\n') + '\n'
  );
}
function services(arm) {
  return docker([
    'ps',
    '--filter',
    'label=com.docker.compose.project=gard-ab-' + arm,
    '--format',
    '{{.Names}}',
  ])
    .split(/\r?\n/)
    .filter(Boolean);
}
function stop(arm) {
  const running = services(arm);
  const names = ['api-1', 'worker-1', 'worker-2', 'postgres-1'].map(
    (s) => 'gard-ab-' + arm + '-' + s,
  );
  if (running.some((s) => !names.includes(s))) throw Error('Unexpected services');
  for (const group of [names.slice(0, 3), names.slice(3)]) {
    const found = group.filter((s) => running.includes(s));
    if (found.length) docker(['stop', '--timeout', '25', ...found], { stream: true });
  }
}
// Run after collection. An independent QA database, no model or service credentials.
function qa() {
  assert.ok(services('a').includes('gard-ab-a-postgres-1'));
  const name = 'gard_python_qa';
  if (psql('a', "SELECT count(*) FROM pg_database WHERE datname='gard_python_qa'") === '0') {
    docker(['exec', 'gard-ab-a-postgres-1', 'createdb', '-U', owner, name]);
    psql('a', snapshot(), name);
  }
  const tests = readdirSync(join(root, 'backend/tests'))
    .filter(
      (f) =>
        /^test_(boundaries|contracts|coordination|observe|policy|runtime|supervisor|targets)(_|\.)/.test(
          f,
        ) && f.endsWith('.py'),
    )
    .map((f) => 'tests/' + f)
    .sort();
  const bind = (from, into) => [
    '--mount',
    'type=bind,readonly,source=' + join(root, from) + ',target=' + into,
  ];
  const result = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--pull',
      'never',
      '--read-only',
      '--network',
      'gard-ab-a_default',
      '--user',
      '65534:65534',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--tmpfs',
      '/tmp:rw,nosuid,size=64m',
      ...bind('backend', '/project/backend'),
      ...bind('tests/fixtures', '/project/tests/fixtures'),
      ...bind('knowledge', '/project/knowledge'),
      ...bind('.local/ab-a.env', '/project/.local/migration.env'),
      '-e',
      'GARD_MIGRATION_CONTAINER=1',
      '-e',
      'GARD_DATABASE=' + name,
      '-e',
      'GARD_SESSION_SECRET=fixture-only-000000000000000000000000000000000000000000000',
      '-w',
      '/project/backend',
      base,
      'python',
      '-B',
      '-m',
      'pytest',
      '-q',
      '--tb=short',
      '-p',
      'no:cacheprovider',
      ...tests,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 180000 },
  );
  console.log(result.stdout);
  assert.equal(result.status, 0);
  assert.ok(!/\d+ skipped/.test(result.stdout));
}
if (action === 'qa') {
  qa();
} else if (action === 'stop') {
  for (const arm of arms) stop(arm);
} else {
  assert.ok(
    action === 'up' && original && resolve(original) !== resolve(root),
    'up <original Node checkout> | stop',
  );
  for (const arm of arms)
    assert.equal(services(arm).length, 0, 'Already running, collect results before stop');
  const envFile = (file) => parseEnv(readFileSync(join(original, file), 'utf8'));
  const daily = envFile('.env'),
    reader = envFile('.local/lot-reader.env');
  const image = docker(['image', 'inspect', base, '--format', '{{.Id}}']);
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const sql = snapshot();
  const fingerprint = createHash('sha256').update(sql).digest('hex');
  mkdirSync(join(root, '.local'), { recursive: true });
  const creds = Object.fromEntries(
    ['LOT_ES_USER', 'LOT_ES_PASSWORD', 'DEEPSEEK_API_KEY', 'RAGFLOW_API_KEY'].map((k) => {
      const v = k.startsWith('LOT') ? reader[k] : daily[k];
      if (!v) throw Error('Missing ' + k);
      return [k, v];
    }),
  );
  const started = [];
  try {
    for (const arm of arms) {
      const path = join(root, '.local', 'ab-' + arm + '.env');
      if (!existsSync(path))
        writeFileSync(path, 'GARD_MIGRATION_PASSWORD=' + randomBytes(32).toString('hex') + '\n', {
          flag: 'wx',
          mode: 0o600,
        });
      const password = parseEnv(readFileSync(path, 'utf8')).GARD_MIGRATION_PASSWORD;
      const env = {
        ...process.env,
        ...creds,
        AB_IMAGE: image,
        AB_ARM: arm,
        AB_PASSWORD: password,
        AB_VARIANT: arm.toUpperCase(),
        AB_PORT: arm === 'a' ? '3011' : '3012',
        AB_MODEL: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash',
        AB_BASE: daily.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
        GARD_SESSION_SECRET: randomBytes(32).toString('hex'),
      };
      const up = (...items) =>
        docker(
          [
            'compose',
            '-p',
            'gard-ab-' + arm,
            '-f',
            'backend/acceptance/compose.supervisor.yaml',
            'up',
            '-d',
            '--force-recreate',
            '--pull',
            'never',
            '--wait',
            ...items,
          ],
          { env },
        );
      started.push(arm);
      up('postgres');
      psql(arm, sql);
      const summary = psql(
        arm,
        'SELECT ' +
          [...tables.slice(0, 4), 'app.workflow_runs', 'app.visitors', 'workflow.checkpoints']
            .map((t) => '(select count(*) from ' + t + ')')
            .join(',') +
          ';',
      );
      assert.equal(summary, '1|44|56|56|0|0|0');
      up('--no-deps', '--scale', 'worker=2', 'api', 'worker');
      const locks = psql(
        arm,
        "select count(distinct pid) from pg_locks where locktype='advisory' and classid=193805 and objid=1 and objsubid=2 and granted and mode='ShareLock';",
      );
      assert.equal(locks, '2');
      console.log(arm, env.AB_PORT, summary, locks, 'workers', env.AB_MODEL, image, fingerprint);
    }
  } catch (e) {
    for (const arm of started) stop(arm);
    throw e;
  }
}
