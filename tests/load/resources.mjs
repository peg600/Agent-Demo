import { execFile } from 'node:child_process';
import { get } from 'node:http';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const intervalMs = 1000;

async function docker(...args) {
  const { stdout } = await exec('docker', args, { timeout: 6000, windowsHide: true });
  return stdout.trim();
}

async function readStats(socketPath, apiVersion, id) {
  const response = await new Promise((resolve, reject) => {
    const req = get(
      {
        socketPath,
        path: '/v' + apiVersion + '/containers/' + id + '/stats?stream=false&one-shot=true',
        signal: AbortSignal.timeout(6000),
      },
      resolve,
    );
    req.on('error', reject);
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error('Docker container stats returned HTTP ' + response.statusCode);
  }
  let body = '';
  for await (const part of response) body += part;
  const stats = JSON.parse(body);
  const cpu = stats.cpu_stats.cpu_usage.total_usage;
  const mem = stats.memory_stats;
  const inactiveFile = mem.stats.total_inactive_file ?? mem.stats.inactive_file;
  if (!(cpu > 0 && mem.usage > 0 && Number.isFinite(inactiveFile)))
    throw new Error('Missing Linux container CPU or working-set memory counters');
  return { cpu, memory: mem.usage - inactiveFile };
}

async function connections(postgresId) {
  const counts = await docker(
    'exec',
    postgresId,
    'psql',
    '-U',
    'gard_load',
    '-d',
    'gard_load',
    '-At',
    '-c',
    `SELECT count(*) FILTER (WHERE application_name='gard-load-worker'),
            count(*) FILTER (WHERE application_name='gard-worker-checkpoint')
     FROM pg_stat_activity WHERE datname=current_database()`,
  );
  const [ordinary, checkpoint] = counts.split('|').map(Number);
  if (![ordinary, checkpoint].every(Number.isInteger)) throw new Error('Invalid connection counts');
  return { ordinary, checkpoint, total: ordinary + checkpoint };
}

export async function measureResources(workerIds, postgresId, work) {
  if (![...workerIds, postgresId].every((id) => /^[0-9a-f]{12,64}$/.test(id)))
    throw new Error('Expected Docker container IDs');
  const endpoint =
    process.env.DOCKER_HOST ||
    (await docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'));
  let socketPath;
  if (endpoint.startsWith('unix://')) socketPath = endpoint.slice('unix://'.length);
  else if (endpoint.startsWith('npipe://'))
    socketPath = endpoint.slice('npipe://'.length).replaceAll('/', '\\');
  else
    throw new Error('Resource sampling requires a local Docker Unix socket or Windows named pipe');
  const apiVersion = await docker('version', '--format', '{{.Server.APIVersion}}');
  const samples = [];
  const start = performance.now();
  async function sample() {
    const started = performance.now();
    const [stats, db] = await Promise.all([
      Promise.all(workerIds.map((id) => readStats(socketPath, apiVersion, id))),
      connections(postgresId),
    ]);
    samples.push({
      offsetMs: Math.round(started - start),
      readMs: Math.round(performance.now() - started),
      cpuSeconds: stats.reduce((sum, { cpu }) => sum + cpu, 0) / 1e9,
      workingSetMiB: stats.reduce((sum, { memory }) => sum + memory, 0) / 2 ** 20,
      connections: db,
    });
  }
  await sample();
  let pending;
  let samplingError;
  const timer = setInterval(() => {
    if (pending || samplingError) return;
    pending = sample()
      .catch((error) => {
        samplingError = error;
      })
      .finally(() => {
        pending = undefined;
      });
  }, intervalMs);
  try {
    await work();
  } finally {
    clearInterval(timer);
    await pending;
  }
  if (samplingError) throw samplingError;
  await sample();
  const first = samples[0];
  const last = samples.at(-1);
  const durationMs = last.offsetMs - first.offsetMs;
  const cpuSeconds = last.cpuSeconds - first.cpuSeconds;
  if (durationMs <= 0 || cpuSeconds < 0) throw new Error('Invalid worker CPU measurement window');
  return {
    intervalMs,
    durationMs,
    cpuSeconds,
    averageCpuPercent: (100_000 * cpuSeconds) / durationMs,
    peakWorkingSetMiB: Math.max(...samples.map((s) => s.workingSetMiB)),
    peakConnections: Object.fromEntries(
      ['ordinary', 'checkpoint', 'total'].map((key) => [
        key,
        Math.max(...samples.map((s) => s.connections[key])),
      ]),
    ),
    samples,
  };
}
