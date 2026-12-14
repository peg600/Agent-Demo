// Rebuild the reviewed autumn batch without checking catalogue essays into Git.
// Run after pnpm build:shared. This command never stages, approves or publishes.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { lotRowSchema } from '../packages/contracts/dist/index.js';
import batch from '../tests/fixtures/guardian-autumn-2026/painting-30.json' with { type: 'json' };

const labels = new Map([
  ['题识', 'inscription'],
  ['题款', 'inscription'],
  ['钤印', 'seal'],
  ['印文', 'seal'],
  ['上款', 'dedicatee'],
  ['来源', 'provenance'],
]);

function catalogue(detail) {
  const passages = [];
  for (const quote of [detail.style, detail.material, detail.size, detail.age]) {
    if (quote?.trim()) passages.push({ kind: 'description', quote: quote.trim() });
  }
  for (const block of [detail.signature, detail.description]) {
    if (!block) continue;
    const lines = block.split(/<br\s*\/?>|\r?\n/iu).map((s) => s.trim());
    // Some labels occupy a separate line. Only bind the following line,
    // never the entire remainder of a multiline catalogue essay.
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const m = /^(题\s*[识款]|钤\s*印|印\s*文|上\s*款|来\s*源)(?:\s*[:：]\s*|\s+|$)(.*)$/u.exec(
        line,
      );
      if (!m) {
        passages.push({ kind: 'description', quote: line });
        continue;
      }
      const quote = m[2] || lines[++i];
      if (!quote) throw Error('Missing catalogue field');
      passages.push({ kind: labels.get(m[1].replace(/\s/gu, '')), quote });
    }
  }
  if (!passages.length || passages.some((p) => /<[^>]+>/u.test(p.quote)))
    throw Error('Empty or unexpected catalogue markup');
  return passages;
}

export function toLot(detail, sourceUrl) {
  if (detail.withdraw || !detail.author?.trim() || !detail.name.startsWith(detail.author))
    throw Error('Withdrawn lot or ambiguous artist');
  return lotRowSchema.parse({
    eventId: detail.auctionId.toLowerCase(),
    sessionId: detail.categoryId.toLowerCase(),
    lotId: String(detail.id),
    itemCode: Number(detail.itemCode),
    artistName: detail.author.replace(/\s/gu, ''),
    title: detail.name.slice(detail.author.length).trim(),
    sourceUrl,
    passages: catalogue(detail),
  });
}

export function checksum(row) {
  return createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

export function verifyLot(entry, detail) {
  const { sha256, ...fields } = entry;
  const expected = lotRowSchema.parse({ eventId: batch.eventId, ...fields, passages: [] });
  const row = toLot(detail, expected.sourceUrl);
  if (checksum(row) !== sha256 || Object.keys(fields).some((key) => row[key] !== expected[key]))
    throw Error('Catalogue changed, review item ' + expected.itemCode);
  return row;
}

async function readDetail(page, sourceUrl) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => new URL(r.url()).pathname.endsWith('/auction_item/web/get_auction_item/dynamic'),
      { timeout: 20000 },
    ),
    page.goto(sourceUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }),
  ]);
  if (!response.ok()) throw Error('Guardian detail API returned HTTP ' + response.status());
  return (await response.json()).data.auctionItemVO;
}

async function main() {
  const offline = process.argv.includes('--offline');
  const folder = new URL('../.local/', import.meta.url);
  const rows = [];
  let browser;
  try {
    if (!offline) {
      const { chromium } = await import('@playwright/test');
      browser = await chromium.launch({ headless: true });
    }
    const page = await browser?.newPage({ locale: 'zh-CN' });
    for (const entry of batch.lots) {
      const { sha256, ...fields } = entry;
      if (!/^[a-f0-9]{64}$/u.test(sha256)) throw Error('Missing snapshot checksum');
      const { sourceUrl, itemCode } = lotRowSchema.parse({
        eventId: batch.eventId,
        ...fields,
        passages: [],
      });
      const cache = new URL('task033-detail-' + itemCode + '.json', folder);
      const detail = page
        ? await readDetail(page, sourceUrl)
        : JSON.parse(await readFile(cache, 'utf8'));
      rows.push(verifyLot(entry, detail));
      if (page) await pause(800);
    }
  } finally {
    await browser?.close();
  }
  await mkdir(folder, { recursive: true });
  const path = new URL('guardian-painting-' + Date.now() + '.json', folder);
  await writeFile(path, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
  console.info('Verified', rows.length, 'lots:', path.href);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
