import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [image, ...extra] = process.argv.slice(2);
assert(image && !image.startsWith('-') && !extra.length, 'Usage: node manual/verify-compose.mjs <local patched image reference>');
const cwd = fileURLToPath(new URL('../', import.meta.url));
const root = join(cwd, '.local');
const hex = (length) => randomBytes(length).toString('hex');
await mkdir(root, { recursive: true, mode: 0o700 });
const dir = await mkdtemp(join(root, 'manual-compose-'));
const project = `fakkah-manual-audit-${hex(6)}`;
const envFile = join(dir, 'fixtures.env');
const secrets = Object.fromEntries(['POSTGRES_PASSWORD', 'REDIS_PASSWORD', 'GATEWAY_SESSION', 'GATEWAY_CRYPTO',
  'UPSTREAM_A_SESSION', 'UPSTREAM_A_CRYPTO', 'UPSTREAM_B_SESSION', 'UPSTREAM_B_CRYPTO',
  'FIXTURE_A_KEY', 'FIXTURE_B_KEY', 'FIXTURE_CONTROL'].map((key) => [key, hex(32)]));
await writeFile(envFile, Object.entries(secrets).map(([key, value]) => `${key}=${value}\n`).join(''), { mode: 0o600 });
const env = { ...process.env, ...secrets, FAKKAH_TEST_RUN_DIR: dir.replaceAll('\\', '/'), FAKKAH_TEST_IMAGE: image };
const compose = ['compose', '-p', project, '--env-file', envFile, '-f', 'compose.yaml', '-f', 'manual/compose.verify.yaml'];
function command(args, capture = false, timeout = 120_000) {
  const result = spawnSync('docker', args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
  assert(result.status === 0, `Docker ${args[0]} failed (${result.error?.code || result.status || result.signal})`);
  return result.stdout;
}

const imageId = command(['image', 'inspect', '--format', '{{.Id}}', image], true).trim();
assert(/^sha256:[a-f0-9]{64}$/.test(imageId));
let runner, runnerExit;
console.log(`Disposable project: ${project}; synthetic outputs: ${dir}`);
try {
  command([...compose, 'up', '-d', '--wait', '--wait-timeout', '90', 'gateway', 'mock-a']);
  const id = command([...compose, 'ps', '-q', 'gateway'], true).trim();
  assert(/^[a-f0-9]{64}$/.test(id));
  assert.equal(command(['inspect', '--format', '{{.Image}}', id], true).trim(), imageId, 'Running gateway image mismatch');
  assert.equal(command(['network', 'inspect', '--format', '{{.Internal}}', `${project}_default`], true).trim(), 'true');
  assert.equal(command([...compose, 'ps', '--services', '--status', 'running'], true).trim().split(/\s+/).sort().join(' '),
    'gateway mock-a postgres redis', 'Unexpected ingress or fixture service');
  runner = spawn('docker', [...compose, 'run', '--rm', '--no-deps', '-T', 'runner'], { cwd, env, stdio: 'inherit' });
  const exit = new Promise((resolve) => {
    runner.once('exit', (status) => { runnerExit = status ?? 1; resolve(runnerExit); });
    runner.once('error', () => { runnerExit = 1; resolve(1); });
  });
  for (const [step, act] of [
    ['restart', () => command([...compose, 'restart', 'gateway', 'redis'])],
    ['logs', async () => {
      await mkdir(join(dir, 'logs'), { recursive: true });
      command([...compose, 'cp', 'gateway:/data/logs/.', join(dir, 'logs')]);
      const logs = command([...compose, 'logs', '--no-color', '--no-log-prefix', 'gateway'], true);
      await writeFile(join(dir, 'process.log'), logs, { mode: 0o600 });
    }],
  ]) {
    const deadline = Date.now() + 180_000;
    const request = join(dir, `${step}.request`);
    while (runnerExit === undefined && !existsSync(request) && Date.now() < deadline) await sleep(250);
    if (runnerExit !== undefined) break;
    assert(existsSync(request), `Timed out waiting for test step ${step}`);
    await act();
    await writeFile(join(dir, `${step}.done`), 'ok', { flag: 'wx' });
  }
  assert.equal(await Promise.race([exit, sleep(30_000, -1, { ref: false })]), 0, 'Compose verifier failed');
  await writeFile(join(dir, 'image.json'), JSON.stringify({ imageId, internalNetwork: true, publishedPorts: false }, null, 2));
} finally {
  if (runner && runnerExit === undefined) runner.kill();
  // Only the randomly named synthetic project created above is ever removed.
  command([...compose, 'down', '--volumes', '--remove-orphans']);
}
