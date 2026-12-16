import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const alias = 'fakkah-demo-model';
const prompt = { model: alias, messages: [{ role: 'user', content: 'Demo fixture only.' }], max_tokens: 16 };
const ids = ['a', 'b'];
const pass = () => `F!a1${randomBytes(18).toString('hex')}`;

export function topology(docker) {
  return docker ? { gateway: 'http://gateway:3000', a: 'http://upstream-a:3000', b: 'http://upstream-b:3000',
    ma: 'http://mock-a:3000', mb: 'http://mock-b:3000' } : { gateway: 'http://127.0.0.1:3100',
    a: 'http://127.0.0.1:3101', b: 'http://127.0.0.1:3102', ma: 'http://127.0.0.1:3201', mb: 'http://127.0.0.1:3202' };
}

async function request(origin, path, { method = 'GET', headers, body } = {}) {
  const response = await fetch(`${origin}${path}`, { method, headers: { 'Accept-Language': 'en', ...headers,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
  body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(18000) });
  const raw = await response.text(); // drains SSE including the terminator; stream assertions parse each SSE event
  let data;
  try { data = JSON.parse(raw); } catch { /* SSE */ }
  return { status: response.status, type: (response.headers.get('content-type') || '').split(';')[0], data, raw };
}

function api(origin, headers) {
  return async (path, method = 'GET', body) => {
    const r = await request(origin, path, { headers, method, body });
    assert(r.status === 200 && r.data?.success === true,
      `${method} ${path.replace(/\/\d+(?=\/|$)/g, '/:id')} refused (HTTP ${r.status})`);
    return r.data.data;
  };
}

async function signIn(origin, account) {
  const data = await api(origin)('/api/user/login', 'POST', account);
  assert(data.access_token && data.user.id, 'Missing dashboard session');
  const headers = { Authorization: `Bearer ${data.access_token}`, 'New-Api-User': String(data.user.id) };
  return { uid: data.user.id, headers, api: api(origin, headers) };
}

async function option(admin, key, value) { await admin.api('/api/option/', 'PUT', { key, value: String(value) }); }

async function setup(origin, model, retries) {
  const anonymous = api(origin);
  assert((await anonymous('/api/setup')).status === false, 'Provisioning requires a fresh test database');
  const root = { username: 'pocroot', password: pass() };
  await anonymous('/api/setup', 'POST', { ...root, confirmPassword: root.password, SelfUseModeEnabled: false, DemoSiteEnabled: false });
  const admin = await signIn(origin, root);
  const options = { QuotaForNewUser: 100000, RetryTimes: retries, AutomaticRetryStatusCodes: '503',
    AutomaticDisableChannelEnabled: false, AutomaticEnableChannelEnabled: false, LogConsumeEnabled: true,
    'channel_affinity_setting.enabled': false, RegisterEnabled: false, PasswordRegisterEnabled: false,
    ModelRatio: JSON.stringify({ [model]: 1 }), CompletionRatio: JSON.stringify({ [model]: 2 }),
    CacheRatio: JSON.stringify({ [model]: 0.5 }), ModelPrice: '{}' };
  for (const [key, value] of Object.entries(options)) await option(admin, key, value);
  return { root, admin };
}

async function createUser(origin, admin, username, model) {
  const account = { username, password: pass() };
  await admin.api('/api/user/', 'POST', { ...account, role: 1 });
  const session = await signIn(origin, account);
  const token = { name: `${username}-key`, remain_quota: 10000, expired_time: -1, unlimited_quota: false,
    model_limits_enabled: true, model_limits: model, group: 'default' };
  await session.api('/api/token/', 'POST', token);
  const record = (await session.api('/api/token/')).items.find(({ name }) => name === token.name);
  assert(record, 'Token not listed');
  const { key } = await session.api(`/api/token/${record.id}/key`, 'POST');
  assert(typeof key === 'string' && /^[A-Za-z0-9]+$/.test(key) && key.length >= 32, 'Missing relay key');
  return { account, ...session, key: `sk-${key}`, tokenId: record.id };
}

async function channel(admin, cfg) {
  const value = { status: 1, weight: 1, priority: 10, group: 'default', auto_ban: 0, ...cfg };
  const created = await admin.api('/api/channel/', 'POST', { mode: 'single', channel: { ...value, priority: value.priority - 1 } });
  assert(created?.id > 0, 'Missing new channel ID');
  // rc.52 does not refresh the in-memory channel cache on create. Applying the
  // intended priority through the editor API refreshes it without a restart or DB access.
  await admin.api('/api/channel/', 'PUT', { id: created.id, priority: value.priority });
  const item = await admin.api(`/api/channel/${created.id}`);
  assert(item?.id === created.id && item.type === cfg.type && item.priority === value.priority, 'Unexpected channel type or priority');
  return { id: item.id, ...value };
}

function reject(r, label) {
  assert([401, 403].includes(r.status) || (r.status === 200 && r.data?.success === false), `${label} was not denied (HTTP ${r.status})`);
}

async function scanProcessLogs(output, values) {
  const dirs = ['gateway', 'upstream-a', 'upstream-b'];
  for (const instance of dirs) {
    const paths = [join(output, instance, 'process.log')];
    const appLog = join(output, instance, 'logs');
    for (const name of await readdir(appLog)) if (name.endsWith('.log')) paths.push(join(appLog, name));
    for (const path of paths) {
      const text = await readFile(path, 'utf8');
      assert(values.every((value) => !text.includes(value)), 'Plaintext test credential found in process/application logs');
    }
  }
}

export async function run({ urls, secrets, output, assertRunning = () => {}, docker = false }) {
  for (const k of ['FIXTURE_A_KEY', 'FIXTURE_B_KEY', 'FIXTURE_CONTROL']) assert(/^[a-f0-9]{64}$/.test(secrets[k] ?? ''), `Bad or missing ${k}`);
  await mkdir(output, { recursive: true, mode: 0o700 });
  const file = join(output, 'results.json');
  const report = { runtime: docker ? 'Docker/PostgreSQL/Redis' : 'Windows/SQLite', release: 'v1.0.0-rc.52', checks: [] };
  async function check(name, task, fatal = false) {
    try {
      const detail = await task();
      report.checks.push({ name, status: 'PASS', ...(detail !== undefined ? { detail } : {}) });
      console.log(`PASS ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    } catch (error) {
      report.checks.push({ name, status: 'FAIL', detail: error.message });
      console.log(`FAIL ${name}: ${error.message}`);
      if (fatal) throw new Error(`Blocked after ${name}; see results.json`);
    } finally { await writeFile(file, `${JSON.stringify(report, null, 2)}\n`); }
  }
  await check('Fresh local instances healthy', async () => {
    await Promise.all([urls.gateway, urls.a, urls.b].map(async (origin) => {
      for (let step = 0; step < 60; step++) {
        assertRunning();
        try { if ((await request(origin, '/api/status')).data?.success) return; } catch { /* booting */ }
        await sleep(500);
      }
      throw new Error('Local readiness timed out');
    }));
    assertRunning();
    for (const origin of [urls.gateway, urls.a, urls.b]) {
      const status = await api(origin)('/api/status');
      assert(status.version === 'v1.0.0-rc.52', 'Unexpected running New API version');
      assert((await api(origin)('/api/setup')).status === false, 'Use fresh dedicated PoC volumes; refusing to mutate existing instances');
    }
  }, true);

  let gateway, customer, other;
  const upstreams = {};
  const channels = {};
  await check('Seed via supported dashboard APIs: two Type 60 channels, separate upstream keys', async () => {
    for (const id of ids) {
      const model = `model-${id}`;
      const { root, admin } = await setup(urls[id], model, 0);
      const user = await createUser(urls[id], admin, `relay${id}`, model);
      upstreams[id] = { root, user };
      await channel(admin, { type: 1, name: `fixture-${id}`, base_url: urls[`m${id}`], key: secrets[`FIXTURE_${id.toUpperCase()}_KEY`], models: model });
    }
    gateway = await setup(urls.gateway, alias, 1);
    customer = await createUser(urls.gateway, gateway.admin, 'poccustomer', alias);
    other = await createUser(urls.gateway, gateway.admin, 'pocother', alias);
    for (const id of ids) {
      channels[id] = await channel(gateway.admin, { type: 60, name: `poc-upstream-${id}`, base_url: urls[id],
        key: upstreams[id].user.key, models: alias, model_mapping: JSON.stringify({ [alias]: `model-${id}` }), priority: id === 'a' ? 20 : 10 });
    }
    assert(new Set([customer.key, other.key, ...ids.map(id => channels[id].key)]).size === 4, 'Relay credentials must differ');
    const port = docker ? Number(process.env.POC_PORT || 3100) : 3100;
    assert(Number.isInteger(port) && port > 1024 && port < 65536, 'Invalid loopback port');
    await writeFile(join(output, 'credentials.json'), `${JSON.stringify({ baseURL: `http://127.0.0.1:${port}/v1`,
      model: alias, gatewayRoot: gateway.root, customerAccount: customer.account, customerKey: customer.key }, null, 2)}\n`, { mode: 0o600 });
  }, true);

  const privateValues = [gateway.root.password, other.account.password, other.key, secrets.FIXTURE_CONTROL, secrets.FIXTURE_A_KEY, secrets.FIXTURE_B_KEY,
    ...ids.flatMap((id) => [upstreams[id].root.password, channels[id].key, channels[id].base_url, channels[id].name])];
  const responses = [];
  const bearer = (key) => ({ Authorization: `Bearer ${key}` });
  const chat = async (input = {}, { actor = customer, headers, query = '' } = {}) => {
    const r = await request(urls.gateway, `/v1/chat/completions${query}`, { method: 'POST', headers: { ...bearer(actor.key), ...headers }, body: { ...prompt, ...input } });
    if (actor === customer) responses.push(r.raw);
    return r;
  };
  const observe = async (id, status) => {
    const r = await request(urls[`m${id}`], '/_fixture', { headers: { 'x-fixture-control': secrets.FIXTURE_CONTROL },
      ...(status === undefined ? {} : { method: 'PUT', body: { status } }) });
    assert(r.status === 200, 'Fixture control refused');
    return r.data;
  };
  const attempts = async () => Promise.all(ids.map(async (id) => (await observe(id)).attempts));
  const expectHops = async (before, expected) => {
    const after = await attempts();
    for (const [i, id] of ids.entries()) {
      const seen = after[i].slice(before[i].length);
      assert(seen.length === (expected[id] ?? []).length, `Unexpected number of fixture ${id} attempts`);
      seen.forEach((hit, n) => assert(hit.authorizationMatched && hit.modelMatched && hit.status === expected[id][n], `Fixture ${id} received wrong model, credential or status`));
    }
  };
  function answer(r, id) {
    assert(r.status === 200 && r.data?.choices?.[0]?.message?.content === `fixture-${id}`, `Expected fixture ${id} completion (HTTP ${r.status})`);
    return r.data;
  }
  const logs = async (actor = customer) => (await actor.api('/api/log/self?p=1&page_size=100')).items ?? [];
  const self = async () => customer.api('/api/user/self');
  const quota = async () => (await customer.api(`/api/token/${customer.tokenId}`)).remain_quota;
  const billed = [];
  let baseline, walletBefore, tokenBefore;
  await check('Start metering baseline', async () => {
    baseline = (await logs()).length;
    walletBefore = (await self()).quota;
    tokenBefore = await quota();
    assert(walletBefore > 0 && tokenBefore > 0, 'A positive wallet and token budget are required');
  }, true);
  await check('Model discovery exposes the public alias only', async () => {
    const r = await request(urls.gateway, '/v1/models', { headers: bearer(customer.key) });
    responses.push(r.raw);
    assert(r.status === 200 && r.data?.data?.map((m) => m.id).join(',') === alias, 'Unexpected customer catalog');
  });
  await check('A: basic routing and mapping to A', async () => {
    const before = await attempts();
    const data = answer(await chat(), 'a');
    await expectHops(before, { a: [200] });
    billed.push({ stream: false, usage: data.usage, model: data.model });
  });
  await check('C: A returns 503, then same request succeeds on B', async () => {
    const before = await attempts();
    await observe('a', 503);
    try {
      const data = answer(await chat(), 'b');
      await expectHops(before, { a: [503], b: [200] });
      billed.push({ stream: false, usage: data.usage, model: data.model });
    } finally { await observe('a', 0); }
  });
  await check('B/D: change B priority in admin API, same request/key/alias maps to B', async () => {
    await gateway.admin.api('/api/channel/', 'PUT', { id: channels.b.id, priority: 30 });
    const before = await attempts();
    const data = answer(await chat(), 'b');
    await expectHops(before, { b: [200] });
    billed.push({ stream: false, usage: data.usage, model: data.model });
  });
  await check('E: SSE chunks, finish event, usage, DONE, and B mapping', async () => {
    const before = await attempts();
    const r = await chat({ stream: true, stream_options: { include_usage: true } });
    assert(r.status === 200 && r.type === 'text/event-stream', `Expected SSE (HTTP ${r.status})`);
    const frames = r.raw.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
    assert(frames.at(-1) === '[DONE]', 'Missing SSE terminator');
    const events = frames.slice(0, -1).map((frame) => JSON.parse(frame));
    const chunks = events.flatMap((e) => e.choices ?? []);
    const values = chunks.map((c) => c.delta?.content ?? '').filter(Boolean);
    assert(values.length >= 2 && values.join('') === 'fixture-b' && chunks.some((c) => c.finish_reason === 'stop'), 'Unexpected SSE content or finish event');
    const usage = events.find((e) => e.usage)?.usage;
    assert(usage, 'Missing SSE usage');
    await expectHops(before, { b: [200] });
    assert((await observe('b')).attempts.at(-1).stream, 'Fixture did not receive a streaming request');
    billed.push({ stream: true, usage, models: events.map((e) => e.model) });
  });
  await check('F: exact usage, log and wallet/key reconciliation', async () => {
    const current = await logs();
    const rows = current.slice(0, current.length - baseline).filter((row) => row.model_name === alias && row.type === 2);
    const deltas = { wallet: walletBefore - (await self()).quota, token: tokenBefore - await quota() };
    const summary = rows.map((row) => ({ stream: row.is_stream, prompt: row.prompt_tokens, completion: row.completion_tokens, units: row.quota }));
    const reported = billed.map(({ stream, usage }) => ({ stream, prompt: usage?.prompt_tokens, completion: usage?.completion_tokens,
      total: usage?.total_tokens, cached: usage?.prompt_tokens_details?.cached_tokens ?? null,
      reasoning: usage?.completion_tokens_details?.reasoning_tokens ?? null }));
    console.log(`Metering evidence ${JSON.stringify({ reported, summary, deltas })}`);
    assert(rows.length === 4 && summary.filter((row) => row.stream).length === 1, 'Expected three non-streaming rows and one streaming row');
    assert(reported.length === 4 && reported.every((row) => row.prompt === 8 && row.completion === 4 && row.total === 12), 'Unexpected reported base token counts');
    assert(summary.every((row) => row.prompt === 8 && row.completion === 4 && row.units === 15), 'Expected 15 units per success with cached weighting');
    assert(deltas.wallet === 60 && deltas.token === 60, 'Expected exactly 60 total wallet and token units');
    return { reported, summary, deltas };
  });
  await check('Provider metadata: normal bodies and SSE echo only the public model', () => {
    assert(billed.length === 4, 'Missing successful relays for the metadata check');
    const nonStreamMismatch = billed.filter((item) => !item.stream && item.model !== alias).length;
    const streamMismatch = billed.find((item) => item.stream).models.filter((model) => model !== alias).length;
    assert(!nonStreamMismatch && !streamMismatch, `Non-alias model in ${nonStreamMismatch}/3 JSON responses and ${streamMismatch} SSE events`);
  });
  await check('Admin controls eligible group, channel availability and configured weight', async () => {
    const admin = gateway.admin.api;
    const update = (patch) => admin('/api/channel/', 'PUT', { id: channels.b.id, ...patch });
    const status = (value) => admin(`/api/channel/${channels.b.id}/status`, 'POST', { status: value });
    const route = async (id) => {
      const start = await attempts();
      answer(await chat(), id);
      await expectHops(start, { [id]: [200] });
    };
    await option(gateway.admin, 'GroupRatio', JSON.stringify({ default: 1, 'poc-private': 1 }));
    try {
      await update({ group: 'poc-private' });
      await route('a'); // higher-priority B is no longer eligible for the customer's default-group key
      await update({ group: 'default' });
      assert(await status(2), 'Admin did not disable B');
      await route('a');
      assert(await status(1), 'Admin did not re-enable B');
      await route('b');
      await update({ priority: 20, weight: 7 });
      const stored = await admin(`/api/channel/${channels.b.id}`);
      assert(stored.priority === 20 && stored.weight === 7, 'Same-priority weighting configuration did not persist');
    } finally {
      await status(1);
      await update({ group: 'default', priority: 30, weight: 1 });
    }
  });
  await check('Relay rejects invalid key and aliases; ignores provider hints', async () => {
    const start = await attempts();
    const invalid = await chat({}, { actor: { key: 'invalid-fixture-key' } });
    assert(invalid.status === 401, 'Expected missing/invalid key error');
    for (const model of ['model-a', `${alias}:a`, `a/${alias}`]) {
      const r = await chat({ model });
      assert(r.status >= 400 && r.data?.error, 'Unexpected alias accepted');
    }
    await expectHops(start, {});
    answer(await chat({ provider: 'a', channel: 'a' }, { headers: { 'X-Provider': 'a', 'X-Channel': 'a' }, query: '?provider=a&channel=a' }), 'b');
    await expectHops(start, { b: [200] });
  });
  await check('Both failed: controlled 503 error, no charge', async () => {
    const start = await attempts();
    const startWallet = (await self()).quota;
    const startToken = await quota();
    try {
      for (const id of ids) await observe(id, 503);
      const r = await chat();
      assert(r.status === 503 && r.data?.error, `Expected structured 503 (got ${r.status})`);
      await expectHops(start, { a: [503], b: [503] });
      assert(startWallet === (await self()).quota && startToken === await quota(), 'Failed relay charged wallet or token');
    } finally { for (const id of ids) await observe(id, 0); }
  });
  await check('Access: relay key and normal dashboard session cannot read/edit channels or read provider keys', async () => {
    for (const headers of [bearer(customer.key), customer.headers]) {
      for (const [method, path, body] of [
        ['GET', '/api/channel/'], ['GET', `/api/channel/${channels.a.id}`], ['POST', `/api/channel/${channels.a.id}/key`],
        ['PUT', '/api/channel/', { id: channels.a.id, priority: 999 }], ['GET', '/api/option/'], ['GET', '/api/log/'],
      ]) {
        const r = await request(urls.gateway, path, { method, headers, body });
        responses.push(r.raw);
        reject(r, 'Management request');
      }
    }
    assert((await gateway.admin.api(`/api/channel/${channels.a.id}`)).priority === 20, 'Channel priority changed after permission probes');
  });
  await check('Access: customer cannot read another wallet, key, or usage rows', async () => {
    answer(await chat({}, { actor: other }), 'b');
    for (const [method, path] of [['GET', `/api/user/${other.uid}`], ['GET', `/api/token/${other.tokenId}`], ['POST', `/api/token/${other.tokenId}/key`]]) {
      const r = await request(urls.gateway, path, { method, headers: customer.headers });
      responses.push(r.raw);
      reject(r, 'Other customer lookup');
    }
    assert((await logs(other)).length > 0 && (await logs()).every((row) => row.username === 'poccustomer'), 'Usage is not scoped to owning user');
  });
  await check('Access: sampled customer surfaces do not contain upstream secrets/URLs/names', async () => {
    for (const [path, headers] of [['/api/user/self', customer.headers], ['/api/log/self', customer.headers],
      ['/api/pricing', customer.headers], ['/v1/dashboard/billing/usage', bearer(customer.key)]]) {
      const r = await request(urls.gateway, path, { headers });
      assert(r.status === 200 && r.data && r.data.success !== false && !r.data.error, 'Customer surface unavailable');
      responses.push(r.raw);
    }
    assert(responses.every((text) => privateValues.every((value) => !text.includes(value))), 'Sampled customer surface contains private provider metadata or credential');
  });
  await check('Access: customer usage surfaces hide internal channel IDs', async () => {
    const tokenLogs = await request(urls.gateway, '/api/log/token', { headers: bearer(customer.key) });
    assert(tokenLogs.status === 200 && tokenLogs.data?.success && Array.isArray(tokenLogs.data.data), 'Token log endpoint unavailable');
    const dashboard = await logs();
    const exposes = (rows) => rows.some((row) => row.channel || row.channel_id);
    assert(dashboard.length > 0 && tokenLogs.data.data.length > 0, 'No usage rows for metadata check');
    assert(!exposes(dashboard) && !exposes(tokenLogs.data.data),
      `Internal channel IDs present (dashboard logs: ${exposes(dashboard)}, token logs: ${exposes(tokenLogs.data.data)})`);
  });
  if (!docker) await check('Native process and application logs: no plaintext sampled credentials', () =>
    scanProcessLogs(output, [...privateValues.filter((item) => !item.startsWith('http') && !item.startsWith('poc-upstream-')), customer.key]
      .flatMap((item) => item.startsWith('sk-') ? [item, item.slice(3)] : [item])));
  if (!docker) {
    let OpenAI;
    try { ({ default: OpenAI } = await import('openai')); }
    catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
    if (OpenAI) await check('OpenAI SDK: discovery, JSON, SSE, errors and usage', async () => {
      const config = { baseURL: `${urls.gateway}/v1`, maxRetries: 0, timeout: 15000 };
      const client = new OpenAI({ ...config, apiKey: customer.key });
      const before = await quota();
      assert.deepEqual((await client.models.list()).data.map(({ id }) => id), [alias]);
      const completion = await client.chat.completions.create(prompt);
      assert.equal(completion.choices[0].message.content, 'fixture-b');
      assert.equal(completion.usage.total_tokens, 12);
      let output = '', usage;
      for await (const chunk of await client.chat.completions.create({ ...prompt, stream: true, stream_options: { include_usage: true } })) {
        output += chunk.choices[0]?.delta.content ?? '';
        if (chunk.usage) usage = chunk.usage;
      }
      assert.equal(output, 'fixture-b');
      assert.equal(usage?.total_tokens, 12);
      await assert.rejects(new OpenAI({ ...config, apiKey: 'invalid-fixture-key' }).chat.completions.create(prompt), { status: 401 });
      assert.equal(before - await quota(), 30);
    });
  }
  return report.checks.every(({ status }) => status === 'PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] !== '--docker') throw new Error('Use node local.mjs native or docker compose run --rm runner');
    if (!await run({ urls: topology(true), secrets: process.env, output: '/result', docker: true })) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
