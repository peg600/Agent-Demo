// Synthetic two-page fixture. Only the second page is a raster image.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const code = `
from reportlab.pdfgen.canvas import Canvas
from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.utils import ImageReader
from io import BytesIO
import sys
stream=BytesIO()
p=Canvas(stream,invariant=1)
p.setFont("Helvetica",18)
p.drawString(80,710,"Collection policy. Present your receipt.")
p.showPage()
image=Image.new("RGB",(920,140),"white")
ImageDraw.Draw(image).text((10,28),"Bring an ID card.",fill="black",font=ImageFont.load_default(size=74))
p.drawImage(ImageReader(image),55,640,width=475,height=74)
p.showPage()
p.save()
sys.stdout.buffer.write(stream.getvalue())
`;
const doc = execFileSync(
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
    code,
  ],
  { windowsHide: true },
);
const folder = new URL('../../.local/inbox/', import.meta.url);
writeFileSync(new URL('scan.pdf', folder), doc);
writeFileSync(
  new URL('scan.json', folder),
  JSON.stringify([
    {
      file: 'scan.pdf',
      key: 'test-scan-039',
      title: '局部扫描演练',
      url: null,
      scope: { kind: 'general' },
      template: 'auto',
      effectiveAt: '2026-01-01T00:00:00Z',
      expiresAt: '2030-01-01T00:00:00Z',
      gold: [
        {
          kind: 'paraphrase',
          query: 'Which proof of identity should I bring?',
          answer: 'ID card',
          evidence: ['Bring an ID card.'],
        },
      ],
    },
  ]),
);
