// Same immutable, non-customer test artifact as tests/integration/docling-live.test.mjs.
import { execFileSync } from 'node:child_process';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const url = 'https://www.cguardian.com/images/GD-2026-CN006/pdfbooks/GD-2026-CN006-008-031.pdf';
const browser = await chromium.launch({ headless: true });
let bytes;
try {
  const ctx = await browser.newContext();
  const response = await ctx.request.get(url, { maxRedirects: 0, timeout: 120000 });
  assert.equal(response.status(), 200);
  assert.equal(response.headers()['content-type'], 'application/pdf');
  assert.ok(Number(response.headers()['content-length']) <= 40000000);
  bytes = await response.body();
} finally {
  await browser.close();
}
assert.equal(
  createHash('sha256').update(bytes).digest('hex'),
  'ab9d9bbcb31b26e2e318bbd6d89c4960b23f46cea5c8dd008668447e1e588b85',
);
const code = `
from docling_parse.pdf_parser import DoclingPdfParser
from hashlib import sha256
from io import BytesIO
import sys,json
b=sys.stdin.buffer.read(40000001)
assert b.startswith(b'%PDF-') and len(b)<=40000000
p=DoclingPdfParser(loglevel="fatal").load(path_or_stream=BytesIO(b))
try:
    assert p.number_of_pages()==161
    page=p.get_page(page_no=9)
    text=''.join(''.join(x.text.split()) for x in page.textline_cells)
    assert 'APP使用指南' in text
    start=text.index('本场拍卖会保证金')
    print(json.dumps(dict(digest=sha256(b).hexdigest(),quote=text[start:text.index('。',start)+1]),ensure_ascii=False))
finally: p.unload()
`;
const endpoint = execFileSync(
  'docker',
  ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
  { encoding: 'utf8', windowsHide: true },
).trim();
assert.ok(!process.env.DOCKER_HOST && /^(npipe|unix):\/\//u.test(endpoint));
const { digest, quote } = JSON.parse(
  execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--network=none',
      '--read-only',
      '--tmpfs',
      '/tmp:size=64m',
      '--memory=1800m',
      '--cpus=2',
      '--cap-drop=ALL',
      '--pull=never',
      '-i',
      'gard-docling:031',
      'python',
      '-c',
      code,
    ],
    { input: bytes, encoding: 'utf8', windowsHide: true, timeout: 90000 },
  ),
);
assert.equal(quote, '本场拍卖会保证金5000元起，拍卖会的竞买额度比例为1：5。');

const file = 'official-p9.txt';
const root = new URL('../../.local/inbox/', import.meta.url);
assert.equal(digest, 'ab9d9bbcb31b26e2e318bbd6d89c4960b23f46cea5c8dd008668447e1e588b85');
writeFileSync(new URL(file, root), '中国当代书画图录第9页 APP使用指南 3.保证金\n' + quote);
writeFileSync(
  new URL('official.json', root),
  JSON.stringify([
    {
      file,
      template: 'rules',
      key: 'py-demo-031-p9',
      title: '中国当代书画图录第9页 APP使用指南',
      url: url + '#page=9',
      scope: {
        kind: 'session',
        eventId: 'gd-2026-cn006',
        sessionId: 'gd-2026-cn006-008-031',
        channel: 'online',
      },
      effectiveAt: '2026-01-01T00:00:00Z',
      expiresAt: '2030-01-01T00:00:00Z',
      gold: [
        {
          kind: 'paraphrase',
          query: 'APP竞买保证金多少元起？',
          evidence: [quote],
          answer: '5000元起',
        },
      ],
    },
  ]),
);
console.log('Official page and digest verified, excerpt stored in ignored inbox');
