import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  lotDocumentId,
  lotDocumentSchema,
  lotFingerprint,
  lotReadAlias,
  lotStagingIndex,
  lotRefSchema,
  lotVectorSchema,
  type LotDocument,
  type LotReference,
  type LotEmbedding,
} from '@gard/contracts';
import { lotCandidateMapping, type LotCandidateStore } from './lots.js';
import { releaseTarget } from './releases.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const model = 'Qwen/Qwen3-Embedding-0.6B';
const dimensions = 1024;

function docker(args: string[], body?: unknown, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      args,
      { cwd: root, windowsHide: true, timeout: 35000, signal, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(Error('Local Compose request failed'));
        else resolve(stdout.trim());
      },
    );
    child.stdin?.on('error', () => reject(Error('Compose input failed')));
    child.stdin?.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function service(name: 'es01' | 'tei' | 'tei-rerank') {
  const id = await docker(['compose', '-p', 'gard-local', '-f', 'compose.yaml', 'ps', '-q', name]);
  if (!/^[a-f0-9]{64}$/u.test(id)) throw Error('Expected one local service');
  // Only the ES container expands its own password. Every path is generated
  // internally and input JSON travels on stdin, never as shell syntax.
  const curl =
    name === 'es01'
      ? ['sh', '-c', 'exec curl -q -u "elastic:$ELASTIC_PASSWORD" "$@"', 'curl']
      : ['curl', '-q'];
  const port = name === 'es01' ? 9200 : 80;
  return async (
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const response = await docker(
      [
        'exec',
        '-i',
        id,
        ...curl,
        '--noproxy',
        '*',
        '-sS',
        '--max-time',
        '25',
        '-X',
        method,
        '-w',
        '\\n%{http_code}',
        ...(body === undefined
          ? []
          : ['-H', 'Content-Type: application/json', '--data-binary', '@-']),
        `http://127.0.0.1:${port}/${path}`,
      ],
      body,
      signal,
    );
    const status = Number(response.slice(-3));
    const payload = JSON.parse(response.slice(0, -3));
    if (
      status === 404 &&
      (payload.found === false || payload.result === 'not_found' || path.startsWith('_alias/'))
    )
      return null;
    if (status < 200 || status >= 300) throw Error('Local lot request failed: ' + status);
    return payload;
  };
}

export function inventoryNames(connection: string | undefined, local = false) {
  const db = releaseTarget(connection, local).pathname.slice(1);
  if (db === 'gard_agent') return { index: lotStagingIndex, alias: lotReadAlias };
  if (!/^gard_e2e_[a-z0-9_]{1,52}$/u.test(db)) throw Error('Expected a scratch database');
  return { index: db + '_lots', alias: db + '_lots_read' };
}

function checkedVersion(doc: LotDocument, ref: LotReference) {
  const fields = lotFingerprint(doc, { model, dimensions }, digest);
  if (
    lotDocumentId(doc) !== lotDocumentId(ref) ||
    fields.contentHash !== doc.contentHash ||
    fields.recordVersion !== ref.recordVersion ||
    fields.embeddingKey !== doc.embeddingKey ||
    fields.catalogueText !== doc.catalogueText ||
    doc.embeddingModel !== model ||
    doc.vector?.length !== dimensions
  )
    throw Error('Invalid lot version');
  return doc;
}

export async function localLotStore(
  connection: string | undefined,
  local: boolean,
  create: boolean,
) {
  const { index, alias } = inventoryNames(connection, local);
  const endpoint = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^(npipe|unix):\/\//.test(endpoint) || process.env.DOCKER_HOST)
    throw Error('Local Docker only');
  const es = await service('es01');
  let current = await es('GET', '_alias/' + alias);
  if (!current && create) {
    const { mappings } = lotCandidateMapping(dimensions);
    z.object({ index: z.literal(index), acknowledged: z.literal(true) }).parse(
      await es('PUT', index, {
        settings: { number_of_shards: 1, number_of_replicas: 0 },
        mappings,
        aliases: { [alias]: { is_write_index: false } },
      }),
    );
    current = await es('GET', '_alias/' + alias);
  }
  z.strictObject({
    [index]: z.object({
      aliases: z.object({ [alias]: z.object({ is_write_index: z.literal(false) }) }),
    }),
  }).parse(current);
  if (create) {
    // Legacy indices use dynamic=strict. Add only the non-indexed evidence
    // object to this verified, application-owned index. Never change an alias.
    const mappings = z
      .record(
        z.string(),
        z.object({ mappings: z.object({ properties: z.record(z.string(), z.unknown()) }) }),
      )
      .parse(await es('GET', index + '/_mapping'));
    const existing = mappings[index]!.mappings.properties.extraction;
    if (existing === undefined) {
      const { extraction } = lotCandidateMapping(dimensions).mappings.properties;
      z.object({ acknowledged: z.literal(true) }).parse(
        await es('PUT', index + '/_mapping', { properties: { extraction } }),
      );
    } else z.object({ enabled: z.literal(false) }).parse(existing);
  }
  const idSchema = z.string().regex(/^[1-9]\d{0,29}-[0-9a-f]{64}$/u);
  const store: LotCandidateStore = {
    async get(_target, id, signal) {
      const found = await es('GET', index + '/_doc/' + idSchema.parse(id), undefined, signal);
      if (!found) return null;
      return z.object({ _id: z.literal(id), _source: lotDocumentSchema }).parse(found)._source;
    },
    async put(_target, id, doc, signal) {
      if (lotDocumentId(doc) !== id) throw Error('Unexpected candidate');
      z.object({ result: z.literal('created') }).parse(
        await es('PUT', index + '/_create/' + idSchema.parse(id), doc, signal),
      );
    },
    async cachedVector(_target, key, signal) {
      const result = await es(
        'POST',
        index + '/_search',
        { query: { term: { embeddingKey: key } }, size: 1 },
        signal,
      );
      const first = z
        .object({
          hits: z.object({ hits: z.array(z.object({ _source: lotDocumentSchema })).max(1) }),
        })
        .parse(result).hits.hits[0]?._source;
      if (!first) return null;
      if (first.embeddingKey !== key) throw Error('Embedding cache mismatch');
      return checkedVersion(first, first).vector;
    },
  };
  return {
    store,
    embedding: localLotEmbedding,
    async refresh(signal?: AbortSignal) {
      await es('POST', index + '/_refresh', undefined, signal);
    },
    async verify(reference: unknown, signal?: AbortSignal) {
      const ref = lotRefSchema.parse(reference);
      const id = lotDocumentId(ref);
      const response = await es(
        'POST',
        alias + '/_search',
        {
          size: 1,
          query: { ids: { values: [id] } },
        },
        signal,
      );
      const hit = z
        .object({
          timed_out: z.literal(false),
          _shards: z.object({ failed: z.literal(0) }),
          hits: z.object({
            hits: z.tuple([
              z.object({
                _index: z.literal(index),
                _id: z.literal(id),
                _source: lotDocumentSchema,
              }),
            ]),
          }),
        })
        .parse(response).hits.hits[0];
      return checkedVersion(hit._source, ref);
    },
    async remove(reference: unknown) {
      const ref = lotRefSchema.parse(reference);
      const id = lotDocumentId(ref);
      const route = index + '/_doc/' + id;
      const found = await es('GET', route);
      if (!found) return false;
      const hit = z
        .object({
          _index: z.literal(index),
          _id: z.literal(id),
          _source: lotDocumentSchema,
          _seq_no: z.int().nonnegative(),
          _primary_term: z.int().positive(),
        })
        .parse(found);
      checkedVersion(hit._source, ref);
      // A delayed DELETE must never remove a later recreation of the same ID.
      const result = await es(
        'DELETE',
        route + '?if_seq_no=' + hit._seq_no + '&if_primary_term=' + hit._primary_term,
      );
      if (!result) return false;
      z.object({
        _index: z.literal(index),
        _id: z.literal(id),
        result: z.literal('deleted'),
      }).parse(result);
      return true;
    },
  };
}

export async function localLotEmbedding(): Promise<LotEmbedding> {
  const endpoint = await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^(npipe|unix):\/\//.test(endpoint) || process.env.DOCKER_HOST)
    throw Error('Local Docker only');
  const tei = await service('tei');
  z.object({ model_id: z.literal(model) }).parse(await tei('GET', 'info'));
  return {
    model,
    dimensions,
    async embed(text, signal) {
      const [value] = z
        .tuple([lotVectorSchema])
        .parse(await tei('POST', 'embed', { inputs: text, truncate: false }, signal));
      return value;
    },
  };
}

// Evaluation writes only the reviewed corpus to a new scratch index. No alias
// or business release is attached. The caller can never supply an index name.
export async function withLotBenchmark<T>(
  rows: { lotId: string; title: string; catalogueText: string }[],
  run: (provider: {
    embed: LotEmbedding['embed'];
    lexical: (q: string) => Promise<string[]>;
    rerank: (q: string, texts: string[]) => Promise<number[]>;
  }) => Promise<T>,
) {
  const { embed } = await localLotEmbedding();
  const es = await service('es01');
  const encoder = await service('tei-rerank');
  const index = 'gard_e2e_lot_eval_' + randomUUID().replaceAll('-', '');
  const id = z.string().regex(/^[1-9]\d{0,29}$/);
  const response = z.object({ index: z.literal(index), acknowledged: z.literal(true) });
  response.parse(
    await es('PUT', index, {
      settings: { number_of_shards: 1, number_of_replicas: 0 },
      mappings: {
        dynamic: 'strict',
        properties: { title: { type: 'text' }, catalogueText: { type: 'text' } },
      },
    }),
  );
  try {
    for (const row of rows) {
      z.object({ result: z.literal('created') }).parse(
        await es('PUT', index + '/_create/' + id.parse(row.lotId), {
          title: row.title,
          catalogueText: row.catalogueText,
        }),
      );
    }
    await es('POST', index + '/_refresh');
    return await run({
      embed,
      async lexical(query) {
        const r = await es('POST', index + '/_search', {
          size: rows.length,
          _source: false,
          query: { multi_match: { query, fields: ['title^3', 'catalogueText'] } },
        });
        return z
          .object({
            timed_out: z.literal(false),
            _shards: z.object({ failed: z.literal(0) }),
            hits: z.object({ hits: z.array(z.object({ _id: id })) }),
          })
          .parse(r)
          .hits.hits.map((h) => h._id);
      },
      async rerank(query, texts) {
        const scores = z
          .array(
            z.object({
              index: z
                .int()
                .min(0)
                .max(texts.length - 1),
              score: z.number().finite(),
            }),
          )
          .length(texts.length)
          .parse(
            await encoder('POST', 'rerank', { query, texts, truncate: true, raw_scores: false }),
          );
        if (new Set(scores.map((s) => s.index)).size !== texts.length)
          throw Error('Duplicate ranking result');
        return scores.sort((a, b) => b.score - a.score).map((s) => s.index);
      },
    });
  } finally {
    z.object({ acknowledged: z.literal(true) }).parse(await es('DELETE', index));
  }
}
