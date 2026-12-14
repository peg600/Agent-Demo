import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { z } from 'zod';
import { autumnSample } from './lots-sample.js';

const required = ['eventId', 'sessionId', 'lotId', 'itemCode', 'artistName', 'title', 'sourceUrl'];
const columns = new Set([...required, 'creationYear', 'catalogue']);

// The source template uses a comma delimiter, doubled quotes and one header.
// Stop at malformed quoting: skipping a physical line can change the next lot.
function csv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let afterQuote = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char !== '"') value += char;
      else if (text[index + 1] === '"') {
        value += '"';
        index++;
      } else {
        quoted = false;
        afterQuote = true;
      }
    } else if (char === ',' || char === '\n' || char === '\r') {
      row.push(value);
      if (row.length > columns.size) throw Error('Unexpected column count');
      value = '';
      afterQuote = false;
      if (char !== ',') {
        if (row.length > 1 || row[0] !== '') rows.push(row);
        if (rows.length > 1001) throw Error('Batch too large');
        row = [];
        if (char === '\r' && text[index + 1] === '\n') index++;
      }
    } else if (afterQuote) throw Error('Malformed CSV');
    else if (char === '"') {
      if (value) throw Error('Unexpected quote');
      quoted = true;
    } else value += char;
  }
  if (quoted) throw Error('Unclosed quote');
  if (value || row.length || afterQuote) rows.push([...row, value]);
  return rows;
}

const labels = {
  题识: 'inscription',
  题款: 'inscription',
  钤印: 'seal',
  印文: 'seal',
  上款: 'dedicatee',
  来源: 'provenance',
  说明: 'description',
  画面: 'depiction',
} as const;

function passages(text: string) {
  // Preserve original quotes and order. Never infer an artist, year or price.
  const result = [];
  for (const quote of text.split(/\r?\n/u)) {
    if (!quote.trim()) continue;
    const heading = quote.match(/^\s*(题识|题款|钤印|印文|上款|来源|说明|画面)\s*[:：]/u)?.[1] as
      keyof typeof labels | undefined;
    result.push({ kind: heading ? labels[heading] : 'description', quote });
    if (result.length > 256) break;
  }
  return result;
}
const number = (value: string | undefined) =>
  value && /^[1-9]\d*$/u.test(value) ? Number(value) : null;
export function parseLots(text: string, format: string): unknown[] {
  const clean = text.replace(/^\uFEFF/u, '');
  const batch = z.array(z.unknown()).min(1).max(1000);
  if (format === '.json') return batch.parse(JSON.parse(clean));
  if (format !== '.csv') throw Error('Expected CSV or JSON');
  const [header, ...rows] = csv(clean);
  if (
    !header ||
    header.some((name) => !columns.has(name)) ||
    !required.every((name) => header.includes(name)) ||
    new Set(header).size !== header.length
  )
    throw Error('Invalid CSV header');
  return batch.parse(
    rows.map((row) => {
      if (row.length !== header.length) return null;
      const { itemCode, creationYear, catalogue, ...fields } = Object.fromEntries(
        header.map((name, i) => [name, row[i]!]),
      );
      return {
        ...fields,
        itemCode: number(itemCode),
        ...(creationYear && { creationYear: number(creationYear) }),
        passages: passages(catalogue ?? ''),
      };
    }),
  );
}

export async function readLots(path: string) {
  if (path === 'sample') return (await autumnSample()).rows;
  const info = await stat(path);
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw Error('Invalid file size');
  return parseLots(
    new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)),
    extname(path).toLowerCase(),
  );
}
