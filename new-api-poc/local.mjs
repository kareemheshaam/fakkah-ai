import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { fixture } from './mock.mjs';
import { run, topology } from './verify.mjs';

const local = fileURLToPath(new URL('.local/', import.meta.url));
const envPath = fileURLToPath(new URL('.env', import.meta.url));
const secret = () => randomBytes(32).toString('hex');
const keys = ['POSTGRES_PASSWORD', 'REDIS_PASSWORD', 'GATEWAY_SESSION', 'GATEWAY_CRYPTO',
  'UPSTREAM_A_SESSION', 'UPSTREAM_A_CRYPTO', 'UPSTREAM_B_SESSION', 'UPSTREAM_B_CRYPTO',
  'FIXTURE_A_KEY', 'FIXTURE_B_KEY', 'FIXTURE_CONTROL'];
const vars = Object.fromEntries(keys.map((k) => [k, secret()]));
await mkdir(local, { recursive: true, mode: 0o700 });

async function native(exe, hold) {
  if (!exe || !isAbsolute(exe)) throw new Error('Pass the absolute path to the official Windows rc.52 executable');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(exe)) digest.update(chunk);
  if (digest.digest('hex') !== '9971be7b60c1bdbc829106be0a33a1da2096b8bceb21489841c4fc8b07724559') {
    throw new Error('Windows executable SHA-256 does not match rc.52');
  }
  const dir = await mkdtemp(join(local, 'native-'));
  console.log(`Native run directory: ${dir}`);
  const children = [];
  const servers = [];
  const logs = [];
  let interrupt;
  const interrupted = new Promise((resolve) => { interrupt = resolve; });
  const onInterrupt = () => {
    for (const child of children) child.kill();
    interrupt();
  };
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onInterrupt);
  try {
    for (const [id, port] of [['a', 3201], ['b', 3202]]) {
      const server = fixture({ id, key: vars[`FIXTURE_${id.toUpperCase()}_KEY`], control: vars.FIXTURE_CONTROL });
      servers.push(server);
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
    }
    for (const [name, port, keyPrefix] of [['gateway', 3100, 'GATEWAY'], ['upstream-a', 3101, 'UPSTREAM_A'], ['upstream-b', 3102, 'UPSTREAM_B']]) {
      const cwd = join(dir, name);
      await mkdir(cwd);
      const log = await open(join(cwd, 'process.log'), 'wx', 0o600);
      logs.push(log);
      // No inherited SQL, relay, proxy, analytics or provider settings.
      const base = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP'].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
      const child = spawn(exe, ['--log-dir', join(cwd, 'logs')], {
        cwd, windowsHide: true, stdio: ['ignore', log.fd, log.fd],
        env: { ...base, HOST: '127.0.0.1', PORT: String(port), NODE_NAME: name, MEMORY_CACHE_ENABLED: 'true', SQLITE_PATH: join(cwd, 'local.db'),
          SESSION_SECRET: vars[`${keyPrefix}_SESSION`], CRYPTO_SECRET: vars[`${keyPrefix}_CRYPTO`],
          TRUSTED_PROXIES: 'none', ERROR_LOG_ENABLED: 'false', DEBUG: 'false', DEFAULT_LANGUAGE: 'en',
          BATCH_UPDATE_ENABLED: 'false', RELAY_TIMEOUT: '15', RELAY_RESPONSE_HEADER_TIMEOUT: '10' },
      });
      children.push(child);
      await once(child, 'spawn');
    }
    const report = await run({ urls: topology(false), secrets: vars, output: dir,
      assertRunning: () => { if (children.some((child) => child.exitCode !== null || child.signalCode !== null)) throw new Error('An owned New API process exited; see process.log'); } });
    if (!report) process.exitCode = 1;
    if (hold) {
      console.log('Listening on http://127.0.0.1:3100 (Ctrl+C stops the owned processes). See credentials.json in the run directory.');
      await interrupted;
    }
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onInterrupt);
    await Promise.all(children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }));
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    await Promise.all(logs.map((log) => log.close()));
  }
}

try {
  const [command, exe, flag] = process.argv.slice(2);
  if (command === 'init') {
    await writeFile(envPath, Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(''), { flag: 'wx', mode: 0o600 });
    console.log('Wrote local .env; existing files are never overwritten.');
  } else if (command === 'native' && (!flag || flag === '--hold')) {
    await native(exe, flag === '--hold');
  } else throw new Error('Usage: node local.mjs init | node local.mjs native <absolute exe path> [--hold]');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
