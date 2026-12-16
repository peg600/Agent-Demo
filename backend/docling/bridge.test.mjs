// Offline integration. Run after the local Python packages and Docling images have been built.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { respond } from './bridge.mjs';

const fixture = [
  'from io import BytesIO',
  'from reportlab.pdfgen.canvas import Canvas',
  'from docx import Document',
  'import json,base64',
  'pdf=BytesIO()',
  'canvas=Canvas(pdf)',
  'canvas.setFont("Helvetica", 18)',
  'canvas.drawString(100,700,"Guardian sample 2608")',
  'canvas.showPage()',
  'canvas.showPage()',
  'canvas.save()',
  'word=BytesIO()',
  'doc=Document()',
  'doc.add_heading("Registration",level=1)',
  'doc.add_paragraph("Present your ID at the desk.")',
  'table=doc.add_table(rows=2,cols=2)',
  'table.cell(0,0).text="Method"',
  'table.cell(0,1).text="Fee"',
  'table.cell(1,0).text="In person"',
  'table.cell(1,1).text="15%"',
  'doc.save(word)',
  'print(json.dumps([base64.b64encode(f.getvalue()).decode("ascii") for f in (pdf,word)]))',
].join('\n');

test('reject arbitrary operations and invalid OCR locations before running a container', () => {
  for (const op of ['publish', 'ocr', 'delete', 'parse']) {
    const packet = JSON.stringify({ op, data: 'YQ==', page: 0, layout: '--privileged' });
    assert.equal(JSON.parse(respond(packet)).ok, false);
  }
});

test(
  'real Docling PDF/DOCX and isolated page OCR',
  { skip: process.env.GARD_TEST_DOCLING !== '1' },
  async () => {
    const result = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--tmpfs',
        '/tmp:size=64m',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        'gard-docling:035',
        'python',
        '-c',
        fixture,
      ],
      { timeout: 30000, windowsHide: true },
    );
    assert.equal(result.status, 0);
    const worker = [
      'import base64, json, sys',
      'from gard.ingestion import files,segments',
      'pdf,word = map(base64.b64decode, json.loads(sys.stdin.readline()))',
      'pages = files.parse_document(pdf,"pdf")["blocks"]',
      'blocks = files.parse_document(word,"docx")["blocks"]',
      'sections = segments.segment(blocks,"use_tables")',
      'segments.verify(blocks,sections,"use_tables")',
      'assert not segments.quality(sections)',
      'blank = files.bridge_ocr(pdf,2,"paragraph")',
      'retry = files.bridge_ocr(pdf,1,"table")',
      'print(json.dumps([pages,blocks,blank,retry]))',
    ].join('\n');
    const mount = (path, target) => [
      '--mount',
      'type=bind,readonly,source=' +
        fileURLToPath(new URL(path, import.meta.url)) +
        ',target=' +
        target,
    ];
    const child = spawn(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--log-driver=none',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user=65534:65534',
        '-i',
        ...mount('../src', '/project/backend/src'),
        ...mount('../../.local/linux-packages', '/opt/deps'),
        '-e',
        'GARD_DOCLING_BRIDGE=1',
        '-e',
        'PYTHONPATH=/project/backend/src:/opt/deps',
        'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26',
        'python',
        '-B',
        '-c',
        worker,
      ],
      { timeout: 120000, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const closing = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(result.stdout);
    let report;
    for await (const line of lines) {
      const packet = JSON.parse(line);
      if (packet.op) child.stdin.write(respond(line) + '\n');
      else report = packet;
    }
    assert.equal((await closing)[0], 0);
    const [pages, blocks, blank, retry] = report;
    assert.deepEqual(
      pages.map((b) => b.location),
      ['page:1', 'page:2'],
    );
    assert.match(pages[0].text, /2608/);
    assert.equal(pages[1].text, '');
    assert.ok(
      blocks.some(
        (b) => b.location.startsWith('#/texts/') && b.chapter && b.text.includes('Present your ID'),
      ),
    );
    assert.ok(blocks.some((b) => b.location.startsWith('#/tables/') && b.text.includes('15%')));
    assert.equal(blank.blank, true);
    assert.equal(retry.blank, false);
    assert.match(retry.text, /2608/);
  },
);
