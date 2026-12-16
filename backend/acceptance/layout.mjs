import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
const daily = parseEnv(readFileSync(join(process.argv[2], '.env'), 'utf8'));
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { respond } from '../docling/bridge.mjs';
const data = execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '--pull=never',
    '--read-only',
    '--network=none',
    '--tmpfs',
    '/tmp:size=64m',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    'gard-docling:035',
    'python',
    '-c',
    `from io import BytesIO
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.utils import ImageReader
from PIL import Image,ImageDraw,ImageFont
from docx import Document
import json,base64
pdf=BytesIO()
doc=Canvas(pdf,invariant=1)
for page in range(1,31):
    if page in (8,9,10,17):
        im=Image.new("RGB",(1100,220),"white")
        ImageDraw.Draw(im).text((40,60),"Auction registration page %d"%page,fill="black",font=ImageFont.load_default(size=55))
        doc.drawImage(ImageReader(im),35,400,width=520,height=104)
    else:
        doc.drawString(40,500,"Auction rule %d"%page)
    doc.showPage()
doc.save()
word=BytesIO()
d=Document()
d.add_heading("Registration",level=1)
d.add_paragraph("Present your ID at the desk.")
t=d.add_table(rows=2,cols=2)
for i,value in enumerate(["Method","Fee","In person","15%"]):
    t.cell(i//2,i%2).text=value
d.save(word)
print(json.dumps([base64.b64encode(f.getvalue()).decode("ascii") for f in (pdf,word)]))`,
  ],
  { windowsHide: true, encoding: 'utf8' },
);
const result = spawn(
  'docker',
  [
    'run',
    '--rm',
    '--pull=never',
    '--read-only',
    '--log-driver=none',
    '-i',
    '--user=65534:65534',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--tmpfs',
    '/tmp:size=64m',
    '--mount',
    'type=bind,readonly,source=' + join(root, 'backend') + ',target=/project/backend',
    '--mount',
    'type=bind,readonly,source=' + join(root, '.local/linux-packages') + ',target=/opt/deps',
    '-w',
    '/project/backend',
    '-e',
    'GARD_DOCLING_BRIDGE=1',
    '-e',
    'PYTHONPATH=/project/backend/src:/opt/deps',
    'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26',
    'python',
    '-B',
    'acceptance/layout.py',
  ],

  { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] },
);
const closing = once(result, 'close');
const lines = createInterface({ input: result.stdout });
result.stdin.write(
  JSON.stringify({
    files: JSON.parse(data),
    model: daily.DEEPSEEK_CHAT_MODEL || 'deepseek-flash',
    key: daily.DEEPSEEK_API_KEY,
    fixture: JSON.parse(
      readFileSync(join(root, 'tests/fixtures/guardian-autumn-2026/lots.json'), 'utf8'),
    ),
  }) + '\n',
);
for await (const line of lines) {
  const p = JSON.parse(line);
  if (p.op === 'parse' || p.op === 'ocr') result.stdin.write(respond(line) + '\n');
  else if (p.metric) console.log(JSON.stringify(p));
}
process.exitCode = (await closing)[0] ?? 1;
