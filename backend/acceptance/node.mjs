// Old release for comparison and rollback drills only. No access to the daily queue.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const { Client } = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg');
const root = fileURLToPath(new URL('../../', import.meta.url));
const [action, original] = process.argv.slice(2);
const read = (p) => parseEnv(readFileSync(p, 'utf8'));
const { GARD_MIGRATION_PASSWORD: password } = read(join(root, '.local/migration.env'));
const daily = read(join(original, '.env'));
const reader = read(join(original, '.local/lot-reader.env'));
const db = 'gard_e2e_python_compare';
const owner = 'gard_python_owner';
const url = new URL('postgresql://gard_python_owner@gard-python-postgres-1/' + db);
url.password = password;
const env = {
  ...process.env,
  GARD_MATCH_LIMITS: action === 'matched' ? '1' : '0',
  DATABASE_URL: url.href,
  SESSION_SECRET: createHmac('sha256', password).update('node-compare').digest('hex'),
  DEEPSEEK_CHAT_MODEL: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash',
  DEEPSEEK_API_KEY: daily.DEEPSEEK_API_KEY,
  RAGFLOW_API_KEY: daily.RAGFLOW_API_KEY,
  RAGFLOW_DATASET_IDS: daily.RAGFLOW_DATASET_IDS || '',
  LOT_ES_USER: reader.LOT_ES_USER,
  LOT_ES_PASSWORD: reader.LOT_ES_PASSWORD,
};
function docker(args, verbose = true) {
  return execFileSync('docker', args, {
    env,
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    stdio: verbose ? 'inherit' : 'pipe',
  });
}
const compose = (...args) =>
  docker([
    'compose',
    '-p',
    'gard-python-baseline',
    '-f',
    'backend/acceptance/compose.node.yaml',
    ...args,
  ]);
async function seed() {
  const connect = (database) =>
    new Client({ host: '127.0.0.1', port: 55433, user: owner, password, database });
  const to = connect(db),
    from = connect('gard_python');
  try {
    await Promise.all([to.connect(), from.connect()]);
    await from.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await to.query('BEGIN');
    assert.equal((await to.query('SELECT current_database() AS db')).rows[0].db, db);
    assert.equal((await from.query('SELECT count(*) AS n FROM app.conversations')).rows[0].n, '0');
    for (const tab of ['auction_events', 'auctions', 'release_heads', 'release_versions']) {
      const table = 'app.' + tab;
      const records = (await from.query('SELECT json_agg(r)::text AS body FROM ' + table + ' r'))
        .rows[0].body;
      if ((await to.query('SELECT count(*) AS n FROM ' + table)).rows[0].n === '0')
        await to.query(
          'INSERT INTO ' +
            table +
            ' SELECT * FROM json_populate_recordset(null::' +
            table +
            ',$1::json)',
          [records],
        );
      const mismatch = await to.query(
        'SELECT count(*) AS n FROM ((SELECT * FROM ' +
          table +
          ' EXCEPT SELECT * FROM json_populate_recordset(null::' +
          table +
          ',$1::json)) UNION ALL (SELECT * FROM json_populate_recordset(null::' +
          table +
          ',$1::json) EXCEPT SELECT * FROM ' +
          table +
          ')) d',
        [records],
      );
      assert.equal(mismatch.rows[0].n, '0', tab + ' mismatch');
    }
    await to.query('COMMIT');
  } finally {
    await Promise.all([from.end(), to.end()]);
  }
}
if (action === 'up' || action === 'matched') {
  const id = docker(['image', 'inspect', 'gard-agent:local', '--format', '{{.Id}}'], false).trim();
  assert.equal(id, 'sha256:8e5504c773ce4944c77eaabc842b43db8fa306d5d073bcaaf62e94d9bbebce53');
  const pg = ['exec', 'gard-python-postgres-1'];
  if (
    !docker(
      [
        ...pg,
        'psql',
        '-XAt',
        '-U',
        owner,
        '-d',
        'postgres',
        '-c',
        "SELECT 1 FROM pg_database WHERE datname='gard_e2e_python_compare'",
      ],
      false,
    ).trim()
  )
    docker([...pg, 'createdb', '-U', owner, db]);
  compose('run', '--rm', '--no-deps', 'init');
  await seed();
  compose(
    'up',
    ...(action === 'matched' ? ['--force-recreate'] : []),
    '--wait',
    '--pull',
    'never',
    '--scale',
    'worker=2',
    'api',
    'worker',
  );
} else if (action === 'stop') compose('stop', 'api', 'worker');
else throw Error('Use up, matched or stop');
