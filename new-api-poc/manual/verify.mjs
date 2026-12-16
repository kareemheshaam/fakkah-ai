import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixture } from '../mock.mjs';

const [exe, hold] = process.argv.slice(2);
const docker = exe === '--docker' && !hold;
assert(docker || (exe && isAbsolute(exe) && (!hold || hold === '--hold')), 'Usage: node verify.mjs <absolute patched exe path> [--hold], or use the isolated Compose runner');
const local = docker ? '/result' : fileURLToPath(new URL('../.local/', import.meta.url));
await mkdir(local, { recursive: true });
const dir = docker ? local : await mkdtemp(join(local, 'manual-'));
const secret = () => randomBytes(32).toString('hex');
const password = () => 'P0c!a' + secret().slice(0, 30);
const fixtureKey = docker ? process.env.FIXTURE_A_KEY : secret();
const fixtureControl = docker ? process.env.FIXTURE_CONTROL : secret();
assert(/^[a-f0-9]{64}$/.test(fixtureKey ?? '') && /^[a-f0-9]{64}$/.test(fixtureControl ?? ''), 'Invalid fixture secrets');
const fixtureServer = docker ? null : fixture({ id: 'a', key: fixtureKey, control: fixtureControl });
const logPath = join(dir, 'process.log');
const log = docker ? null : await open(logPath, 'wx', 0o600);
const checks = [];
const relayPort = Number(process.env.FAKKAH_TEST_PORT || '3140');
assert(Number.isInteger(relayPort) && relayPort > 1024 && relayPort < 65536);
const startupAttempts = Number(process.env.FAKKAH_TEST_STARTUP_ATTEMPTS || '60');
assert(Number.isSafeInteger(startupAttempts) && startupAttempts > 0 && startupAttempts <= 900);
const origin = docker ? 'http://gateway:3000' : 'http://127.0.0.1:' + relayPort;
let proc;
let intentionalStop = false;
const stopped = () => { intentionalStop = true; proc?.kill(); };
process.once('SIGINT', stopped);
process.once('SIGTERM', stopped);
const base = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'HOME'].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
const logDir = join(dir, 'logs');
const runtimeEnv = { ...base, TEMP: dir, TMP: dir, HOST: '127.0.0.1', PORT: String(relayPort),
  ...(process.env.FAKKAH_TEST_SQL_DSN ? { SQL_DSN: process.env.FAKKAH_TEST_SQL_DSN } : { SQLITE_PATH: join(dir, 'local.db') }),
  ...(process.env.FAKKAH_TEST_REDIS_CONN_STRING ? { REDIS_CONN_STRING: process.env.FAKKAH_TEST_REDIS_CONN_STRING } : {}),
  FAKKAH_MANUAL_MODE: 'true', GENERATE_DEFAULT_TOKEN: 'true', SESSION_SECRET: secret(), CRYPTO_SECRET: secret(),
  // The serial fixture drives multiple accounts and failed attempts from one IP.
  CRITICAL_RATE_LIMIT: '60',
  DEBUG: 'false', TRUSTED_PROXIES: 'none', DEFAULT_LANGUAGE: 'en', BATCH_UPDATE_ENABLED: 'false', ERROR_LOG_ENABLED: 'false' };
const spawnServer = () => spawn(exe, ['--log-dir', logDir], {
  cwd: dir, windowsHide: true, stdio: ['ignore', log.fd, log.fd], env: runtimeEnv,
});

async function dockerStep(name) {
  await writeFile(join(dir, `${name}.request`), '', { flag: 'wx' });
  for (let i = 0; i < 240; i++) {
    assert(!intentionalStop, 'Test canceled');
    try {
      assert.equal(await readFile(join(dir, `${name}.done`), 'utf8'), 'ok');
      return;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for Compose host: ${name}`);
}

async function raw(path, { method = 'GET', body, headers = {} } = {}, baseURL = origin) {
  const response = await fetch(baseURL + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Accept-Language': 'en', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const responseText = await response.text();
  let data;
  try { data = JSON.parse(responseText); } catch { /* e.g. dashboard HTML */ }
  return { status: response.status, data, headers: response.headers, text: responseText };
}

const requireSuccess = (r, label) => {
  assert(r.status === 200 && r.data?.success === true, label + ' failed (HTTP ' + r.status + ', ' + (r.data?.code ?? 'no-code') + ')');
  return r.data.data;
};
const bearer = (key) => ({ Authorization: 'Bearer ' + key });
const guestPost = (path, body) => raw(path, { method: 'POST', body });
const doCheck = async (name, action) => {
  try { await action(); checks.push({ name, status: 'PASS' }); console.log('PASS ' + name); }
  catch (error) { checks.push({ name, status: 'FAIL', detail: error.message }); throw error; }
};

async function session(account) {
  const { user, access_token } = requireSuccess(await guestPost('/api/user/login', account), 'Login');
  assert(access_token && user?.id, 'Missing session');
  const headers = { ...bearer(access_token), 'New-Api-User': String(user.id) };
  return {
    id: user.id, account, headers, token: access_token,
    raw: (path, method = 'GET', body, more = {}) => raw(path, { method, body, headers: { ...headers, ...more } }),
    async api(path, method = 'GET', body, more) { return requireSuccess(await this.raw(path, method, body, more), method + ' ' + path); },
    async proof(scope, context) {
      const data = await this.api('/api/verify', 'POST', { scope, context, method: 'password', password: account.password });
      assert(data?.proof_token);
      return { 'X-Security-Proof': data.proof_token };
    },
  };
}

try {
  let fixtureURL = 'http://mock-a:3000';
  if (!docker) {
    fixtureServer.listen(0, '127.0.0.1');
    await once(fixtureServer, 'listening');
    fixtureURL = 'http://127.0.0.1:' + fixtureServer.address().port;
    proc = spawnServer();
    await once(proc, 'spawn');
  }
  let root, ordinaryAdmin, buyer, other, registrant, raceBuyer, initialKey, newKey, tinyKey;
  let unit, full, partial;
  const model = 'fakkah-manual-demo';
  const orders = '/api/fakkah/orders';
  const review = '/api/fakkah/admin/orders';
  const reveal = '/api/fakkah/key/reveal';
  const rotate = '/api/fakkah/key/rotate';
  const balance = async (actor) => (await actor.api('/api/user/self')).quota;
  const order = (actor, requested_cents = 1000) => actor.api(orders, 'POST', { requested_cents });
  const settle = (id, reference, amount) => root.raw(review + '/' + id + '/settle', 'POST', {
    transfer_reference: reference, action: amount === undefined ? 'full' : 'partial', partial_cents: amount,
  });
  const makeUser = async (username) => {
    const account = { username, password: password() };
    await root.api('/api/user/', 'POST', { ...account, role: 1 });
    return session(account);
  };
  const keyOf = async (actor) => actor.api(reveal, 'POST', {}, await actor.proof('fakkah.key.read'));
  const observe = async () => (await raw('/_fixture', { headers: { 'x-fixture-control': fixtureControl } }, fixtureURL)).data.attempts;
  const ref = () => 'TR-' + secret().slice(0, 12);
  const chat = (key, max_tokens = 64, stream = false) => raw('/v1/chat/completions', {
    method: 'POST', headers: bearer(key),
    body: { model, max_tokens, stream, stream_options: stream ? { include_usage: true } : undefined,
      messages: [{ role: 'user', content: 'Test fixture only.' }] },
  });

  await doCheck('Patched local instance and dashboard assets', async () => {
    let status;
    for (let i = 0; i < startupAttempts && !status; i++) {
      assert((docker || proc.exitCode === null) && !intentionalStop, 'Patched gateway exited');
      try { status = requireSuccess(await raw('/api/status'), 'Status'); } catch { await sleep(400); }
    }
    assert(status?.fakkah_manual_mode && status.version.endsWith('-fakkah-manual'), 'Fakkah manual mode not running');
    unit = status.quota_per_unit;
    assert(unit > 0);
    assert.equal((await raw('/wallet')).status, 200);
    assert.equal((await raw('/keys')).status, 200);
    assert.equal(requireSuccess(await raw('/api/setup'), 'Setup status').status, false, 'Fresh DB required');
  });

  await doCheck('Account creation provisions one managed key and zero credit', async () => {
    const admin = { username: 'manualroot', password: password() };
    requireSuccess(await guestPost('/api/setup', { ...admin, confirmPassword: admin.password, SelfUseModeEnabled: false, DemoSiteEnabled: false }), 'Set up');
    root = await session(admin);
    const staffAccount = { username: 'manualstaff', password: password() };
    await root.api('/api/user/', 'POST', { ...staffAccount, role: 10 }, await root.proof('admin.user.create', { role: 10 }));
    ordinaryAdmin = await session(staffAccount);
    const options = {
      QuotaForNewUser: 990000, PasswordRegisterEnabled: true, RetryTimes: 0,
      ModelRatio: JSON.stringify({ [model]: 1 }), CompletionRatio: JSON.stringify({ [model]: 2 }),
      ModelPrice: '{}', LogConsumeEnabled: true,
    };
    for (const [key, value] of Object.entries(options)) await root.api('/api/option/', 'PUT', { key, value: String(value) });
    buyer = await makeUser('manualbuyer');
    other = await makeUser('manualother');
    const [k1, k2] = await Promise.all([
      buyer.proof('fakkah.key.read'), buyer.proof('fakkah.key.read'),
    ]);
    const both = await Promise.all([buyer.api(reveal, 'POST', {}, k1), buyer.api(reveal, 'POST', {}, k2)]);
    assert.deepEqual(both[0], both[1], 'Concurrent reveals must see the same token');
    initialKey = both[0];
    assert.equal(await balance(buyer), 0);
  });

  await doCheck('Public signup fails closed until all release prerequisites are configured', async () => {
    const ordinary = { username: 'manualsignup', password: password() };
    const setOption = (key, value) => root.raw('/api/option/', 'PUT', { key, value });
    const setPayment = (instructions, support_contact) =>
      root.api('/api/fakkah/admin/payment-settings', 'PUT', { instructions, support_contact });
    const enable = () => setOption('RegisterEnabled', true);
    const status = async () => requireSuccess(await raw('/api/status'), 'Status');
    const blocked = async () => {
      assert.equal((await status()).register_enabled, false);
      assert.equal((await guestPost('/api/user/register', ordinary)).data?.success, false);
    };
    const instructions = 'Synthetic transfer instructions. No payment required.';
    const support = 'support@example.invalid';
    try {
      assert.equal((await status()).fakkah_payment_configured, false);
      assert.equal((await enable()).data?.success, false);
      await blocked();
      await setPayment(instructions, support);
      assert.equal((await status()).fakkah_payment_configured, true);
      assert.equal((await enable()).data?.success, false);
      requireSuccess(await setOption('legal.user_agreement', 'Synthetic agreement.'), 'Save agreement');
      requireSuccess(await setOption('legal.privacy_policy', '   '), 'Save incomplete privacy policy');
      assert.equal((await enable()).data?.success, false, 'Whitespace is not a privacy policy');
      requireSuccess(await setOption('legal.privacy_policy', 'Synthetic privacy notice.'), 'Save privacy policy');
      await setPayment(instructions, '');
      assert.equal((await enable()).data?.success, false, 'Support contact is required');
      await setPayment(instructions, support);
      requireSuccess(await enable(), 'Enable registration');
      assert.equal((await status()).register_enabled, true);
      await setPayment('', support);
      await blocked();
      assert.equal((await session(buyer.account)).id, buyer.id, 'Existing sign-in must still work');
      await setPayment(instructions, support);
      requireSuccess(await guestPost('/api/user/register', ordinary), 'Register');
      registrant = await session(ordinary);
      assert.equal(await balance(registrant), 0);
      const signup = await keyOf(registrant);
      assert(signup.token_id !== initialKey.token_id && signup.key !== initialKey.key);
    } finally {
      requireSuccess(await setOption('RegisterEnabled', false), 'Close registration');
      await setPayment('', '');
      requireSuccess(await setOption('legal.user_agreement', ''), 'Clear fixture agreement');
      requireSuccess(await setOption('legal.privacy_policy', ''), 'Clear fixture privacy notice');
    }
  });

  await doCheck('Register local mock relay channel', async () => {
    const channel = await root.api('/api/channel/', 'POST', { mode: 'single', channel: {
      type: 1, name: 'manual-local-fixture', key: fixtureKey, base_url: fixtureURL, models: model,
      model_mapping: JSON.stringify({ [model]: 'model-a' }), group: 'default', status: 1, priority: 10, weight: 1, auto_ban: 0,
    } });
    assert(channel.id > 0);
    await root.api('/api/channel/', 'PUT', { id: channel.id, priority: 11 });
    const models = await raw('/v1/models', { headers: bearer(initialKey.key) });
    assert.equal(models.status, 200);
    assert(models.data?.data?.some(({ id }) => id === model));
  });

  await doCheck('Permissions, key ownership and one-use verification', async () => {
    assert.equal((await raw(orders)).status, 401);
    assert.equal((await buyer.raw(review)).status, 403);
    assert.equal((await buyer.raw('/api/user/pay', 'POST', { amount: 10 })).status, 403);
    assert.equal((await buyer.raw(reveal, 'POST', {})).status, 403);
    assert.equal((await raw(reveal, { method: 'POST', headers: bearer(initialKey.key), body: {} })).status, 401);
    const readProof = await buyer.proof('fakkah.key.read');
    assert.equal((await buyer.raw(rotate, 'POST', {}, readProof)).status, 403);
    const separateProof = await buyer.proof('fakkah.key.read');
    assert.equal((await other.raw(reveal, 'POST', {}, separateProof)).status, 403);
    const fresh = await buyer.proof('fakkah.key.read');
    const shown = await buyer.raw(reveal, 'POST', {}, fresh);
    assert.match(shown.headers.get('cache-control') || '', /no-store/);
    assert.equal(requireSuccess(shown, 'Reveal').key === initialKey.key, true);
    assert.equal((await buyer.raw(reveal, 'POST', {}, fresh)).status, 403);
    for (const [method, path] of [
      ['POST', '/api/token/'], ['PUT', '/api/token/'], ['DELETE', '/api/token/' + initialKey.token_id],
      ['POST', '/api/token/batch'], ['POST', '/api/token/' + initialKey.token_id + '/key'], ['GET', '/api/token/'],
    ]) assert.equal((await buyer.raw(path, method, method === 'GET' ? undefined : {})).status, 403, method + ' ' + path);
  });

  await doCheck('Only root can review payments or sync Sidrune catalog', async () => {
    assert.equal((await ordinaryAdmin.raw(review)).status, 403);
    assert.equal((await ordinaryAdmin.raw(review + '/1/settle', 'POST', {})).status, 403);
    assert.equal((await ordinaryAdmin.raw('/api/fakkah/admin/sidrune/preview', 'POST', { channel_id: 1 })).status, 403);
    assert.equal((await ordinaryAdmin.raw('/api/fakkah/admin/sidrune/sync', 'POST', { channel_id: 1, fingerprint: '0'.repeat(64) })).status, 403);
  });

  await doCheck('Top-up orders stay disabled until payment and support details are configured', async () => {
    assert.equal((await buyer.api('/api/fakkah/payment-settings')).configured, false);
    assert.equal((await buyer.raw(orders, 'POST', { requested_cents: 1000 })).status, 503);
    const settings = await root.api('/api/fakkah/admin/payment-settings', 'PUT', {
      instructions: 'Local test fixture only. Do not transfer money.',
      support_contact: 'support@example.invalid',
    });
    assert.equal(settings.configured, true);
    assert.equal((await buyer.api('/api/fakkah/payment-settings')).configured, true);
  });

  await doCheck('Zero wallet sends nothing upstream', async () => {
    const before = (await observe()).length;
    const rejected = await chat(initialKey.key);
    assert.equal(
      rejected.status,
      403,
      'Empty wallet returned HTTP ' + rejected.status + ': ' +
        String(rejected.data?.message ?? rejected.text).slice(0, 240)
    );
    assert.equal((await observe()).length, before);
  });

  let firstReference;
  await doCheck('Full $10 confirmation credits stored amount once under concurrency and exact replay', async () => {
    full = await order(buyer);
    assert.equal(full.received_cents, 0);
    assert.equal((await buyer.raw(review + '/' + full.id + '/settle', 'POST', {})).status, 403);
    assert(!(await other.api(orders)).orders.some((o) => o.id === full.id));
    firstReference = ref();
    const race = await Promise.all([settle(full.id, firstReference), settle(full.id, firstReference)]);
    for (const result of race) {
      const receipt = requireSuccess(result, 'Concurrent full settlement');
      assert.equal(receipt.received_cents, 1000);
      assert.equal(receipt.reviewer_id, root.id);
    }
    requireSuccess(await settle(full.id, ' ' + firstReference.toLowerCase() + ' '), 'Normalized replay');
    assert.equal(await balance(buyer), 10 * unit);
    assert.equal((await settle(full.id, ref(), 800)).status, 409);
  });

  await doCheck('Partial $8 credit closes $10 order; duplicate reference cannot credit another wallet', async () => {
    partial = await order(other);
    assert.equal((await settle(partial.id, ref(), 1000)).status, 400);
    assert.equal((await settle(partial.id, firstReference.toLowerCase(), 800)).status, 409);
    assert.equal(await balance(other), 0);
    const reference = ref();
    const receipt = requireSuccess(await settle(partial.id, reference, 800), 'Partial settlement');
    assert.equal(receipt.requested_cents, 1000);
    assert.equal(receipt.received_cents, 800);
    assert.equal(receipt.status, 'partially_confirmed');
    assert.equal(await balance(other), 8 * unit);
    assert.equal((await settle(partial.id, ref())).status, 409);
    const staff = (await root.api(review)).orders.find((row) => row.id === partial.id);
    assert.equal(staff.transfer_reference, reference.toUpperCase());
    assert.equal(staff.reviewer_id, root.id);
    assert(staff.reviewed_at > 0);
    assert(!(await other.api(orders)).orders[0].transfer_reference);
    const a = await order(buyer);
    const b = await order(other);
    const same = ref();
    const concurrent = await Promise.all([settle(a.id, same, 1), settle(b.id, same, 1)]);
    assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await balance(buyer)) + (await balance(other)), 18.01 * unit);
  });

  await doCheck('Positive but insufficient wallet sends nothing upstream', async () => {
    const tiny = await order(registrant, 1);
    requireSuccess(await settle(tiny.id, ref()), 'One-cent top-up');
    tinyKey = await keyOf(registrant);
    const before = (await observe()).length;
    assert.equal((await balance(registrant)), unit / 100);
    const setPrice = (ratio) => root.api('/api/option/', 'PUT', { key: 'ModelRatio', value: JSON.stringify({ [model]: ratio }) });
    await setPrice(1000);
    try {
      assert.equal((await chat(tinyKey.key, 64)).status, 403);
      assert.equal((await observe()).length, before);
      assert.equal((await balance(registrant)), unit / 100);
    } finally {
      await setPrice(1);
    }
  });

  await doCheck('Concurrent wallet requests reserve quota before upstream submission', async () => {
    raceBuyer = await makeUser('manualracebuyer');
    const raceOrder = await order(raceBuyer, 7);
    requireSuccess(await settle(raceOrder.id, ref()), 'Concurrency test top-up');
    const raceKey = await keyOf(raceBuyer);
    const raceWallet = 7 * unit / 100;
    assert.equal(await balance(raceBuyer), raceWallet);
    const setOption = (key, value) => root.api('/api/option/', 'PUT', { key, value: String(value) });
    const before = (await observe()).length;
    await raw('/_fixture', { method: 'PUT', headers: { 'x-fixture-control': fixtureControl }, body: { delay_ms: 1000 } }, fixtureURL);
    await setOption('ModelRatio', JSON.stringify({ [model]: 1900 }));
    try {
      const pair = await Promise.all([chat(raceKey.key, 64), chat(raceKey.key, 64)]);
      assert.deepEqual(pair.map((r) => r.status).sort(), [200, 403], 'Only one request may reserve the available wallet');
      assert.equal((await observe()).length, before + 1, 'Rejected concurrent request reached the upstream fixture');
      let after = await balance(raceBuyer);
      for (let i = 0; i < 50 && after === raceWallet; i++) { await sleep(30); after = await balance(raceBuyer); }
      assert(after >= 0 && after < raceWallet, 'Concurrent usage overspent the funded wallet');
      const entries = (await raceBuyer.api('/api/log/self?p=1&page_size=20')).items;
      const debit = entries.find((row) => row.model_name === model && row.type === 2);
      assert(debit && raceWallet - after === debit.quota, 'Wallet debit and usage record disagree');
    } finally {
      await raw('/_fixture', { method: 'PUT', headers: { 'x-fixture-control': fixtureControl }, body: { delay_ms: 0 } }, fixtureURL);
      await setOption('ModelRatio', JSON.stringify({ [model]: 1 }));
    }
  });

  await doCheck('Rotation revokes old key, preserves token ID/balance/history, and new key is metered', async () => {
    const baseline = await balance(buyer);
    const completed = await chat(initialKey.key);
    assert.equal(completed.status, 200);
    assert.equal(completed.data?.choices?.[0]?.message?.content, 'fixture-a');
    // The upstream response can complete while New API is still settling it.
    let billed = baseline;
    for (let i = 0; i < 50; i++) {
      await sleep(30);
      billed = await balance(buyer);
      const entries = (await buyer.api('/api/log/self?p=1&page_size=50')).items;
      const entry = entries.find((row) => row.model_name === model && row.type === 2);
      if (entry && baseline - billed === entry.quota) break;
    }
    assert(billed < baseline);
    const beforeLogs = (await buyer.api('/api/log/self?p=1&page_size=50')).items;
    const hidesChannel = (entry) => !entry.channel && !entry.channel_id;
    assert(beforeLogs.some((entry) => entry.model_name === model && entry.type === 2));
    assert(beforeLogs.every(hidesChannel), 'Customer dashboard logs exposed an internal channel ID');
    const keyLogs = await raw('/api/log/token', { headers: bearer(initialKey.key) });
    assert(keyLogs.status === 200 && keyLogs.data?.success === true, 'Customer API key usage endpoint failed');
    assert(keyLogs.data.data.some((entry) => entry.model_name === model && entry.type === 2), 'No relay usage returned with customer key');
    assert(keyLogs.data.data.every(hidesChannel), 'Customer API key logs exposed an internal channel ID');
    const proof = await buyer.proof('fakkah.key.rotate');
    newKey = requireSuccess(await buyer.raw(rotate, 'POST', {}, proof), 'Rotate');
    assert.equal(newKey.token_id, initialKey.token_id);
    assert(newKey.key !== initialKey.key);
    assert.equal((await buyer.raw(rotate, 'POST', {}, proof)).status, 403);
    assert.equal((await keyOf(buyer)).key === newKey.key, true);
    assert.equal(await balance(buyer), billed);
    const afterLogs = (await buyer.api('/api/log/self?p=1&page_size=50')).items;
    assert.deepEqual(afterLogs.map(({ id }) => id), beforeLogs.map(({ id }) => id));
    const upstream = (await observe()).length;
    assert.equal((await chat(initialKey.key)).status, 401);
    assert.equal((await observe()).length, upstream);
    const streamed = await chat(newKey.key, 64, true);
    assert.equal(streamed.status, 200);
    assert.match(streamed.text, /data: \[DONE\]/);
    for (let i = 0; i < 50 && (await balance(buyer)) >= billed; i++) await sleep(30);
    assert((await balance(buyer)) < billed);
    const attempts = await observe();
    assert(attempts.length === upstream + 1 && attempts.every((hit) => hit.authorizationMatched && hit.modelMatched));
  });

  await doCheck('Restart repeats migrations and preserves wallet, orders, and key', async () => {
    const balanceBeforeRestart = await balance(buyer);
    if (docker) await dockerStep('restart');
    else {
      const stopped = once(proc, 'exit');
      proc.kill();
      await stopped;
      proc = spawnServer();
      await once(proc, 'spawn');
    }
    let status;
    for (let i = 0; i < startupAttempts && !status; i++) {
      assert((docker || proc.exitCode === null) && !intentionalStop, 'Restarted gateway exited');
      try { status = requireSuccess(await raw('/api/status'), 'Restarted status'); } catch { await sleep(400); }
    }
    assert(status?.fakkah_manual_mode && status.version.endsWith('-fakkah-manual'), 'Restarted gateway not ready');
    const setup = requireSuccess(await raw('/api/setup'), 'Restarted setup status');
    assert.equal(setup.status, true, 'Restart unexpectedly reset setup state');
    root = await session(root.account);
    buyer = await session(buyer.account);
    assert.equal(await balance(buyer), balanceBeforeRestart, 'Restart changed wallet balance');
    const history = await buyer.api(orders);
    assert(history.orders.some((row) => row.id === full.id), 'Restart lost settled order history');
    assert.equal((await keyOf(buyer)).key, newKey.key, 'Restart changed the managed relay key');
    const before = (await observe()).length;
    const completion = await chat(newKey.key, 64);
    assert.equal(completion.status, 200, 'Persisted key failed after restart');
    assert.equal((await observe()).length, before + 1, 'Post-restart request did not reach the fixture');
  });

  await doCheck('No sampled credentials or payment references in gateway logs', async () => {
    if (docker) await dockerStep('logs');
    const paths = [logPath, ...(await readdir(logDir)).filter((p) => p.endsWith('.log')).map((p) => join(logDir, p))];
    const sensitive = [firstReference, firstReference.toUpperCase(), fixtureKey, ...[initialKey, newKey, tinyKey].map(({ key }) => key.slice(3)),
      ...[root, buyer, other, registrant, raceBuyer].flatMap((actor) => [actor.account.password, actor.token])];
    for (const path of paths) {
      const content = await readFile(path, 'utf8');
      assert(sensitive.every((value) => !content.includes(value)), 'Sensitive value was logged');
    }
  });

  if (hold && !intentionalStop) {
    await writeFile(join(dir, 'accounts.json'), JSON.stringify({ baseURL: origin, admin: root.account, customer: buyer.account }, null, 2), { mode: 0o600 });
    console.log('Dashboard: ' + origin + ' | synthetic logins in ' + join(dir, 'accounts.json'));
    if (proc.exitCode === null) await once(proc, 'exit');
  }
} catch (error) {
  console.error(error.message + ' | synthetic run directory: ' + dir);
  process.exitCode = 1;
} finally {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const closed = once(proc, 'exit');
    proc.kill();
    await closed;
  }
  fixtureServer?.closeAllConnections();
  fixtureServer?.close();
  await log?.close();
  const database = docker || process.env.FAKKAH_TEST_SQL_DSN?.startsWith('postgres') ? 'PostgreSQL' :
    process.env.FAKKAH_TEST_SQL_DSN ? 'MySQL' : 'SQLite';
  await writeFile(join(dir, 'manual-results.json'), JSON.stringify({ runtime: docker ? 'Docker' : 'native', database,
    redis: docker || Boolean(process.env.FAKKAH_TEST_REDIS_CONN_STRING), checks }, null, 2));
  console.log('Results: ' + join(dir, 'manual-results.json'));
}


