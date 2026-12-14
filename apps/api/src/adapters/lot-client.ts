import { lotReadAlias, lotRefSchema, lotVectorSchema, type LotEmbedding } from '@gard/contracts';
import { z } from 'zod';
import { createLazyPool } from '../db/pool.js';
import { createLotSearch } from './lot-search.js';

const activeQuery = `SELECT v.ref FROM app.release_heads h
  JOIN app.release_versions v ON v.id=h.current_id AND v.source_key=h.source_key
  WHERE v.kind='lot' AND v.status='published' AND v.approved_at IS NOT NULL
    AND v.effective_at<=clock_timestamp() AND v.expires_at>clock_timestamp()
  ORDER BY v.source_key LIMIT 5001`;

// The worker never receives the ES bootstrap account. A client has only the
// fixed search route and cannot enumerate indices or select a caller's host.
export function lotTransport(env: NodeJS.ProcessEnv, send = fetch) {
  const es = env.LOT_ES_URL ?? 'http://es01:9200';
  const tei = env.LOT_TEI_URL ?? 'http://tei:80';
  if (es !== 'http://es01:9200' || tei !== 'http://tei:80')
    throw Error('Unexpected catalogue endpoint');
  const user = env.LOT_ES_USER;
  const password = env.LOT_ES_PASSWORD;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.LOT_ES_ANONYMOUS === 'true') {
    if (user || password) throw Error('Conflicting catalogue credentials');
  } else {
    if (
      !user ||
      !/^[a-z][a-z0-9_-]{1,63}$/i.test(user) ||
      user.toLowerCase() === 'elastic' ||
      !password
    )
      throw Error('Missing read-only catalogue credentials');
    headers.Authorization = 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
  }
  async function post(
    url: string,
    body: unknown,
    signal: AbortSignal,
    requestHeaders: Record<string, string>,
  ) {
    signal.throwIfAborted();
    const response = await send(url, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw Error('Catalogue request failed');
    return response.json();
  }
  const embedding: LotEmbedding = {
    model: 'Qwen/Qwen3-Embedding-0.6B',
    dimensions: 1024,
    async embed(text, signal) {
      const [vector] = z.tuple([lotVectorSchema]).parse(
        await post(tei + '/embed', { inputs: text, truncate: false }, signal, {
          'Content-Type': 'application/json',
        }),
      );
      return vector;
    },
  };
  return {
    embedding,
    async search(alias: typeof lotReadAlias, body: unknown, signal: AbortSignal) {
      if (alias !== lotReadAlias) throw Error('Unknown catalogue alias');
      return post(es + '/' + lotReadAlias + '/_search', body, signal, headers);
    },
  };
}

export function createOnlineLots(env: NodeJS.ProcessEnv = process.env, send = fetch) {
  if (env.LOT_SEARCH_ENABLED !== 'true') return undefined;
  const { embedding, search } = lotTransport(env, send);
  const pool = createLazyPool(() => env.DATABASE_URL, { max: 2 });
  const client = createLotSearch(
    {
      search,
      async active(signal) {
        signal.throwIfAborted();
        const { rows } = await pool.get().query<{ ref: unknown }>(activeQuery);
        signal.throwIfAborted();
        return rows.map(({ ref }) => lotRefSchema.parse(ref));
      },
    },
    embedding,
  );
  return { ...client, close: pool.close };
}
