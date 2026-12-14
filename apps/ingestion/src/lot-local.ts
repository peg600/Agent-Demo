import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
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

async function service(name: 'es01' | 'tei') {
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
    async embedding(): Promise<LotEmbedding> {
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
    },
    async refresh() {
      await es('POST', index + '/_refresh');
    },
    async verify(reference: unknown) {
      const ref = lotRefSchema.parse(reference);
      const id = lotDocumentId(ref);
      const response = await es('POST', alias + '/_search', {
        size: 1,
        query: { ids: { values: [id] } },
      });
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
      const id = lotDocumentId(lotRefSchema.parse(reference));
      const result = await es('DELETE', index + '/_doc/' + id);
      if (result !== null)
        z.object({ _id: z.literal(id), result: z.literal('deleted') }).parse(result);
    },
  };
}
