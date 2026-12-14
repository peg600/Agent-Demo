import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

export function runLotLifecycle(recovery = false) {
  // Reuse the fully asserted scratch-only test (including its guarded finally
  // blocks). Never kill this child on a retrieval error: let it finish cleanup.
  const { NODE_TEST_CONTEXT: parentContext, ...env } = process.env;
  void parentContext;
  const start = performance.now();
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        '--test',
        '--test-reporter=tap',
        recovery ? 'tests/integration/lot-agent.test.mjs' : 'tests/integration/lot-live.test.mjs',
      ],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        env: {
          ...env,
          GARD_LIVE_LOT_RELEASES: '1',
          GARD_LIVE_LOTS: '0',
          GARD_LIVE_LOT_QUEUE: recovery ? '1' : '0',
          GARD_LIVE_LOT_AGENT: '0',
          GARD_LIVE_LOT_ORPHANS: '0',
          GARD_RELEASE_LOCAL: '0',
        },
        windowsHide: true,
      },
      (error, stdout) => {
        if (
          error ||
          !stdout.includes(
            recovery ? 'lost acknowledgement, expiry' : '5 published, 5 idempotent restages',
          ) ||
          !stdout.includes('# pass 1')
        )
          reject(
            new Error(
              'Isolated lot lifecycle failed or was skipped. Run its dedicated test for details.',
            ),
          );
        else resolve(Math.round(performance.now() - start));
      },
    );
  });
}

const run = promisify(execFile);
async function stats() {
  const { stdout } = await run(
    'docker',
    ['stats', '--no-stream', '--format', '{{.MemUsage}} {{.CPUPerc}}', 'gard-local-es01-1'],
    { windowsHide: true, timeout: 12000 },
  );
  const values = stdout.trim().match(/^([\d.]+)([GMK]i?B)\s*\/\s*[^ ]+\s+([\d.]+)%$/i);
  assert.ok(values, 'Missing ES resource sample');
  return {
    memMiB: Math.round(Number(values[1]) * ({ GiB: 1024, MiB: 1, KiB: 1 / 1024 }[values[2]] ?? 1)),
    cpu: Number(values[3]),
  };
}

// Each iteration runs a fenced, self-cleaning scratch batch. The recovery
// variant deliberately loses the write acknowledgement using a fake store,
// while PostgreSQL and the simultaneous online model/retrieval stay real.
export async function measureWork(mode, work) {
  if (!['concurrent', 'recovery'].includes(mode)) return work(() => true);
  const { stdout } = await run(
    'docker',
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
    { windowsHide: true, timeout: 12000 },
  );
  assert.ok(!process.env.DOCKER_HOST && /^(npipe|unix):\/\//.test(stdout.trim()));
  const baseline = await stats(),
    samples = [],
    batches = [];
  let active = true,
    running = false;
  const recovery = mode === 'recovery';
  const sample = async () => {
    do {
      samples.push(await stats());
      await wait(1000);
    } while (active);
  };
  const background = async () => {
    do {
      running = true;
      try {
        batches.push(await runLotLifecycle(recovery));
      } finally {
        running = false;
      }
    } while (active && batches.length < (recovery ? 15 : 4));
  };
  const query = async () => {
    try {
      if (!recovery) await wait(3000);
      return await work(() => running);
    } finally {
      active = false;
    }
  };
  const results = await Promise.allSettled([background(), sample(), query()]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  console.log(
    'benchmark-load ' +
      JSON.stringify({
        mode,
        baseline,
        esSamples: samples.length,
        esPeakMiB: Math.max(...samples.map((s) => s.memMiB)),
        esPeakCpuPct: Math.max(...samples.map((s) => s.cpu)),
        batchesMs: batches,
        recoveryUsesFakeEs: recovery,
      }),
  );
  return results[2].value;
}
