import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import { z } from 'zod';
import { openReleases, releaseTarget, type Release } from './releases.js';
import { readLots } from './lot-input.js';
import { localLotStore } from './lot-local.js';
import { lotBatch, lotControl } from './lot-queue.js';

const releaseId = z.string().regex(/^[a-f0-9]{64}$/u);
const command = z.union([
  z.tuple([z.enum(['stage', 'enqueue']), z.string().min(1)]),
  z.tuple([z.enum(['status', 'cancel']), z.uuid()]),
  z.tuple([z.literal('retry'), z.uuid(), z.uuid()]),
  z.tuple([z.enum(['resume', 'revise']), z.uuid(), z.string().min(1)]),
  z.tuple([z.enum(['approve', 'publish', 'withdraw']), releaseId], releaseId),
  z.tuple([z.literal('cleanup')]),
]);

function lotOnly(row: Release) {
  if (row.kind !== 'lot') throw Error('Expected lot');
  const { id, sourceKey, status, revision } = row;
  return { id, sourceKey, status, revision };
}
async function catalogue(connection: string) {
  const client = new Client({
    connectionString: connection,
    connectionTimeoutMillis: 3000,
    statement_timeout: 8000,
  });
  await client.connect();
  try {
    const { rows } = await client.query<{
      id: string;
      eventId: string;
    }>(`SELECT a.id,a.event_id AS "eventId"
      FROM app.auctions a JOIN app.auction_events e ON a.event_id=e.id
      WHERE NOT a.is_demo AND NOT e.is_demo`);
    return new Map(rows.map((s) => [s.id, s.eventId]));
  } finally {
    await client.end();
  }
}

// Invoked only by an explicit local operator. Test databases get a matching,
// distinct index and alias; switching a PostgreSQL connection cannot implicitly
// switch the daily catalogue. No command can supply an index name or ES URL.
export async function lotCommand(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const [action, ...targets] = command.parse(args);
  const local = env.GARD_RELEASE_LOCAL === '1';
  if (local && env.GARD_E2E_DATABASE_URL) throw Error('Choose either local or isolated database');
  const connection = releaseTarget(
    local ? env.DATABASE_URL : env.GARD_E2E_DATABASE_URL,
    local,
  ).href;
  const releases = openReleases(connection, local);
  try {
    if (action === 'status' || action === 'cancel' || action === 'retry')
      return {
        action,
        ...(await lotControl({ connection, local }, action, targets[0]!, targets[1], env)),
      };
    if (action === 'stage' || action === 'enqueue' || action === 'resume' || action === 'revise') {
      const rows = await readLots(targets.at(-1)!);
      const parents = await catalogue(connection);
      if (!parents.size) throw Error('Sync the Guardian catalogue first');
      const backend = await localLotStore(connection, local, true);
      const embedding = await backend.embedding();
      return {
        action,
        ...(await lotBatch(
          { connection, local },
          rows,
          parents,
          backend,
          embedding,
          env,
          action,
          targets[0],
        )),
      };
    }
    if (action === 'cleanup') {
      const backend = await localLotStore(connection, local, false);
      const cleaned = await releases.cleanup('lot', async (row) => {
        await backend.remove(row.ref);
      });
      const orphansRemoved = await releases.cleanupLotOrphans(backend.remove);
      return { action, cleaned, orphansRemoved };
    }
    for (const id of targets) lotOnly(await releases.get(id));
    const backend =
      action === 'publish' ? await localLotStore(connection, local, false) : undefined;
    const parents = backend ? await catalogue(connection) : undefined;
    const results = [];
    for (const id of targets) {
      if (action === 'approve') results.push(lotOnly(await releases.approve(id)));
      else if (action === 'withdraw') results.push({ id, changed: await releases.withdraw(id) });
      else
        results.push(
          lotOnly(
            await releases.publish(id, async (row) => {
              lotOnly(row);
              const doc = await backend!.verify(row.ref);
              if (
                parents!.get(doc.sessionId) !== doc.eventId ||
                row.catalogueKey !== doc.sessionId + ':' + doc.itemCode ||
                row.sourceKey !== 'lot:' + doc.lotId
              )
                throw Error('Lot association changed');
            }),
          ),
        );
    }
    return { action, results };
  } finally {
    await releases.close();
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await lotCommand(process.argv.slice(2));
    console.info(JSON.stringify(result));
    if ('failed' in result && result.failed) process.exitCode = 1;
  } catch {
    console.error(
      '请核对目标、迁移、批次和服务。支持 stage|enqueue <sample 或文件>、status|cancel <jobId>、retry <jobId> <itemId>、resume <jobId> <原文件>、revise <itemId> <修订文件>、approve|publish|withdraw <id> [<id>…]、cleanup。',
    );
    process.exitCode = 1;
  }
}
