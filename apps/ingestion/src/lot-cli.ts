import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import { z } from 'zod';
import { openReleases, releaseTarget, type Release } from './releases.js';
import { readLots } from './lot-input.js';
import { localLotStore } from './lot-local.js';
import { stageLots } from './lots.js';

const releaseId = z.string().regex(/^[a-f0-9]{64}$/u);
const command = z.union([
  z.tuple([z.literal('stage'), z.string().min(1)]),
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
    if (action === 'stage') {
      const rows = await readLots(targets[0]!);
      const parents = await catalogue(connection);
      if (!parents.size) throw Error('Sync the Guardian catalogue first');
      const backend = await localLotStore(connection, local, true);
      const embedding = await backend.embedding();
      const reports = await stageLots(
        rows,
        parents,
        backend.store,
        AbortSignal.timeout(30 * 60000),
        embedding,
      );
      await backend.refresh();
      const results = [];
      for (const report of reports) {
        if (!('ref' in report) || report.status === 'duplicate') {
          results.push(report);
          continue;
        }
        try {
          const doc = await backend.verify(report.ref);
          const candidate = await releases.stageLot(report.ref, undefined, undefined, {
            sessionId: doc.sessionId,
            itemCode: doc.itemCode,
          });
          results.push({ ...report, release: lotOnly(candidate) });
        } catch {
          results.push({ row: report.row, status: 'failed', reason: 'verification' });
        }
      }
      return {
        action,
        results,
        failed: results.filter((r) => r.status === 'invalid' || r.status === 'failed').length,
      };
    }
    if (action === 'cleanup') {
      const backend = await localLotStore(connection, local, false);
      const cleaned = await releases.cleanup('lot', (row) => backend.remove(row.ref));
      return { action, cleaned };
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
    if (result.failed) process.exitCode = 1;
  } catch {
    console.error(
      '拍品操作失败，请核对本地目标、迁移、目录、批次、版本状态与服务。用法：stage sample|<file.csv|file.json>、approve|publish|withdraw <id> [<id>…]、cleanup。',
    );
    process.exitCode = 1;
  }
}
