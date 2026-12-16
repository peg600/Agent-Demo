import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
for (const key of readdirSync('/run/secrets'))
  process.env[key] = readFileSync('/run/secrets/' + key, 'utf8').trim();
const db = new URL(process.env.DATABASE_URL);
if (
  db.hostname !== 'gard-python-postgres-1' ||
  db.pathname !== '/gard_e2e_python_compare' ||
  db.username !== 'gard_python_owner'
)
  throw Error('Refuse non-isolated database');
process.env.CHECKPOINT_DATABASE_URL = db.href;
// An optional measurement guard for this isolated replica only. Keep pool ownership,
// timeouts and smaller per-operation budgets. Reject the run if a cap is exceeded.
if (process.env.GARD_MATCH_LIMITS === '1' && process.argv[2] !== 'init') {
  const { Client } = createRequire('/app/apps/api/package.json')('pg');
  const open = Client.prototype.connect;
  let connections = 0;
  Client.prototype.connect = function (...args) {
    if (connections >= 10) {
      console.log(JSON.stringify({ meter: 'limit' }));
      throw new Error('Comparison connection cap');
    }
    connections++;
    this.once('end', () => {
      connections--;
    });
    console.log(JSON.stringify({ meter: 'pool', connections }));
    return open.apply(this, args);
  };
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://api.deepseek.com/responses') return fetchOriginal(url, init);
    const body = JSON.parse(init.body);
    body.max_output_tokens = Math.min(1800, body.max_output_tokens ?? 1800);
    const response = await fetchOriginal(url, { ...init, body: JSON.stringify(body) });
    const usage = await response
      .clone()
      .json()
      .then(
        (d) => d.usage,
        () => null,
      );
    console.log(
      JSON.stringify({
        meter: 'model',
        max: body.max_output_tokens,
        input: usage?.input_tokens ?? null,
        output: usage?.output_tokens ?? null,
      }),
    );
    return response;
  };
}
switch (process.argv[2]) {
  case 'init':
    await import('./apps/api/migrate.mjs');
    if (!process.exitCode) await import('./apps/api/dist/db/setup-checkpoints.js');
    break;
  case 'api':
    await import('./apps/api/dist/server.js');
    break;
  case 'worker':
    await import('./apps/api/dist/worker.js');
    break;
  default:
    throw Error('Unknown command');
}
