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
