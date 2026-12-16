// This adapter runs on the host. An ingestion worker never receives Docker access,
// host file paths, command-line flags, environment variables or image names.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const MAX_BYTES = 8 * 1024 * 1024;
const pdf = Buffer.from('%PDF-');
const docx = Buffer.from('PK\x03\x04');

function docker(args, input) {
  const out = spawnSync('docker', args, {
    input,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 90_000,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (out.error || out.status !== 0) throw new Error('Parser unavailable');
  return out.stdout.toString('utf8').trim();
}

function invoke(data, args) {
  if (!Buffer.isBuffer(data) || data.length > MAX_BYTES) throw new Error('Invalid input');
  if (
    process.env.DOCKER_HOST ||
    !/^(npipe|unix):\/\//u.test(
      docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']),
    )
  ) {
    throw new Error('Local Docker required');
  }
  const raw = docker(
    [
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--log-driver=none',
      '--read-only',
      '--tmpfs',
      '/tmp:size=64m',
      '--memory=1g',
      '--cpus=2',
      '--pids-limit=128',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--user=65534:65534',
      '-i',
      ...args,
    ],
    data,
  );
  const reply = JSON.parse(raw);
  if (reply?.digest !== createHash('sha256').update(data).digest('hex'))
    throw new Error('Bad input digest');
  return reply;
}

export function parse(data) {
  const kind = data.subarray(0, 5).equals(pdf)
    ? 'pdf'
    : data.subarray(0, 4).equals(docx)
      ? 'docx'
      : undefined;
  if (!kind) throw new Error('Unsupported format');
  const result = invoke(data, ['gard-docling:035']);
  if (result.format !== kind) throw new Error('Invalid document');
  return result;
}

export function ocr(data, page, layout) {
  if (
    !data.subarray(0, 5).equals(pdf) ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 100 ||
    !['paragraph', 'table'].includes(layout)
  )
    throw new Error('Invalid OCR request');
  const result = invoke(data, ['gard-docling-ocr:035', String(page), layout]);
  if (result.page !== page) throw new Error('Wrong OCR page');
  return result;
}

export function respond(line) {
  try {
    if (typeof line !== 'string' || line.length > Math.ceil(MAX_BYTES / 3) * 4 + 200)
      throw new Error();
    const msg = JSON.parse(line);
    if (!['parse', 'ocr'].includes(msg.op) || typeof msg.data !== 'string') throw new Error();
    const data = Buffer.from(msg.data, 'base64');
    if (data.toString('base64') !== msg.data) throw new Error();
    const result = msg.op === 'parse' ? parse(data) : ocr(data, msg.page, msg.layout);
    return JSON.stringify({ ok: true, result });
  } catch {
    return JSON.stringify({ ok: false, error: 'PARSER_UNAVAILABLE' });
  }
}
