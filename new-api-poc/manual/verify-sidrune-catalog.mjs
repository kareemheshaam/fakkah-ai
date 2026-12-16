// Disposable live-catalog integration test. It never sends a model-generation request.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
assert(binary?.match(/^[A-Za-z]:\\/), 'Pass an absolute Windows path to the patched executable.');
const workspace = fileURLToPath(new URL('../../', import.meta.url));
const local = fileURLToPath(new URL('../.local/', import.meta.url));
const secretPath = join(workspace, '.sidrune_models_keys');
const temp = await mkdtemp(join(local, 'sidrune-catalog-'));
assert.equal(dirname(resolve(temp)), resolve(local), 'temporary_database_outside_local_workspace');
const password = () => 'P0c!a' + randomBytes(22).toString('hex');
const secret = () => randomBytes(32).toString('hex');
const families = ['GPT', 'CLAUDE', 'DEEPSEEK', 'GLM', 'KIMI', 'GEMINI', 'GROK'];
const checks = [];
const port = 30000 + randomBytes(2).readUInt16BE() % 25000;
const origin = 'http://127.0.0.1:' + port;
let server;
let logHandle;
let providerKeys = {};
let stage = 'read_provider_keys';
let failure;
let catalog;

function record(name, detail) {
  checks.push(name);
  console.log('PASS ' + name + (detail ? ' ' + JSON.stringify(detail) : ''));
}

async function call(base, path, options = {}) {
  const response = await fetch(base + path, {
    method: options.method || 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
    headers: {
      Accept: 'application/json',
      'Accept-Language': 'en',
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const contentType = response.headers.get('content-type') || '';
  assert.match(contentType, /json/i, 'unexpected_content_type');
  return { status: response.status, data: await response.json() };
}

function safeCode(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_]+$/.test(value) ? value : 'none';
}

function data(response, expected = 200) {
  if (response.status !== expected || response.data?.success !== true) {
    throw new Error('api_http_' + response.status + '_code_' + safeCode(response.data?.code));
  }
  return response.data.data;
}

function auth(token) {
  return { Authorization: 'Bearer ' + token };
}

async function login(account) {
  const result = data(await call(origin, '/api/user/login', { method: 'POST', body: account }));
  const headers = { ...auth(result.access_token), 'New-Api-User': String(result.user.id) };
  return {
    headers,
    async api(path, method = 'GET', body) {
      return data(await call(origin, path, { method, body, headers }));
    },
  };
}

try {
  const bytes = await readFile(secretPath);
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  const contents = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^([A-Z]+)=(\S+)$/);
    if (match) providerKeys[match[1]] = match[2];
  }
  assert.deepEqual(Object.keys(providerKeys).sort(), families.toSorted(), 'provider_key_families_incomplete');
  for (const key of Object.values(providerKeys)) assert.match(key, /^[\x21-\x7e]{8,512}$/, 'invalid_provider_credential');
  record('Loaded seven provider keys without displaying them');

  stage = 'start_isolated_gateway';
  logHandle = await open(join(temp, 'process.log'), 'wx', 0o600);
  server = spawn(binary, ['--log-dir', join(temp, 'logs')], {
    cwd: temp,
    windowsHide: true,
    stdio: ['ignore', logHandle.fd, logHandle.fd],
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: process.env.PATH,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOST: '127.0.0.1',
      PORT: String(port),
      SQLITE_PATH: join(temp, 'local.db'),
      FAKKAH_MANUAL_MODE: 'true',
      SESSION_SECRET: secret(),
      CRYPTO_SECRET: secret(),
      DEBUG: 'false',
      TRUSTED_PROXIES: 'none',
      DEFAULT_LANGUAGE: 'en',
      BATCH_UPDATE_ENABLED: 'false',
      ERROR_LOG_ENABLED: 'false',
    },
  });
  await once(server, 'spawn');

  let status;
  for (let i = 0; i < 90 && !status; i++) {
    if (server.exitCode !== null) throw new Error('gateway_exit_code_' + server.exitCode);
    try { status = data(await call(origin, '/api/status')); } catch { await sleep(300); }
  }
  assert(status?.fakkah_manual_mode && status.version.endsWith('-fakkah-manual'), 'patched_gateway_not_ready');
  record('Patched gateway starts with an isolated SQLite database', { version: status.version });

  stage = 'setup_admin';
  const account = { username: 'catalogroot', password: password() };
  data(await call(origin, '/api/setup', { method: 'POST', body: { ...account, confirmPassword: account.password, SelfUseModeEnabled: false, DemoSiteEnabled: false } }));
  const root = await login(account);

  stage = 'create_provider_channels';
  const channelIDs = {};
  for (const family of families) {
    const response = await root.api('/api/channel/', 'POST', {
      mode: 'single',
      channel: {
        type: 1,
        name: 'catalog-test-' + family.toLowerCase(),
        base_url: 'https://cn.sidrune.ai',
        key: providerKeys[family],
        models: 'gpt-5.6-luna',
        group: 'default',
        status: 1,
        priority: 10,
        weight: 1,
        auto_ban: 0,
      },
    });
    assert(Number.isSafeInteger(response.id) && response.id > 0, 'provider_channel_create_failed_' + family);
    channelIDs[family] = response.id;
  }
  record('Created seven temporary Sidrune channels');

  stage = 'preview_catalog';
  const previewResponse = await call(origin, '/api/fakkah/admin/sidrune/preview', {
    method: 'POST', headers: root.headers, body: { channel_ids: channelIDs },
  });
  catalog = data(previewResponse);
  assert.equal(catalog.markup_percent, 30, 'markup_percent_mismatch');
  assert.equal(catalog.groups.length, families.length, 'catalog_family_count_mismatch');
  assert(catalog.models.length > 0 && catalog.models.length <= 200, 'catalog_model_count_out_of_range');
  assert(catalog.groups.every((group) => group.models.length > 0), 'empty_family_model_list');
  assert(catalog.models.every((model) => model.billing_mode === 'token'), 'non_token_model_was_included');
  assert(catalog.models.every((model) => !/image|video/i.test(model.id)), 'image_or_video_model_was_included');
  const serialized = JSON.stringify(catalog);
  assert(Object.values(providerKeys).every((key) => !serialized.includes(key)), 'provider_credential_in_preview');
  record('Preview contains token models only and excludes provider credentials', {
    modelCount: catalog.models.length,
    familyCount: catalog.groups.length,
    unpricedCount: catalog.unpriced_count,
    markupPercent: catalog.markup_percent,
  });

  stage = 'validate_model_price_expressions';
  for (const model of catalog.models) {
    const validation = await call(origin, '/api/option/model_pricing/preview', {
      method: 'POST', headers: root.headers,
      body: {
        model_name: model.id,
        pricing: {
          'billing_setting.billing_mode': 'tiered_expr',
          'billing_setting.billing_expr': model.expression,
        },
      },
    });
    if (validation.status !== 200 || validation.data?.success !== true) {
      let message = typeof validation.data?.message === 'string' ? validation.data.message : 'no_error_message';
      for (const key of Object.values(providerKeys)) message = message.replaceAll(key, '[redacted]');
      message = message.replace(/(?:postgres(?:ql)?|mysql|sqlite):\S+/gi, '[redacted]').replace(/[^A-Za-z0-9_.:-]+/g, '_').slice(0, 180);
      console.error('PRICE_VALIDATION_REJECTED model=' + model.id + ' status=' + validation.status + ' reason=' + message);
      throw new Error('model_price_validation_rejected_' + model.id);
    }
  }
  record('All catalog price expressions pass the pricing editor validator');

  stage = 'sync_catalog';
  const syncResult = data(await call(origin, '/api/fakkah/admin/sidrune/sync', {
    method: 'POST', headers: root.headers,
    body: { channel_ids: channelIDs, fingerprint: catalog.fingerprint },
  }));
  assert.equal(syncResult.model_count, catalog.models.length, 'synced_model_count_mismatch');
  assert.equal(syncResult.family_count, families.length, 'synced_family_count_mismatch');
  record('Catalog sync saved all model prices and channel model lists', syncResult);

  stage = 'verify_saved_model_prices';
  const query = new URLSearchParams();
  for (const model of catalog.models) query.append('model', model.id);
  const saved = await root.api('/api/option/model_pricing?' + query.toString());
  const byName = new Map(saved.entries.map((entry) => [entry.model_name, entry]));
  for (const model of catalog.models) {
    const entry = byName.get(model.id);
    assert(entry, 'saved_model_missing');
    assert.equal(entry.configured['billing_setting.billing_mode'], 'tiered_expr', 'saved_billing_mode_mismatch');
    assert.equal(entry.configured['billing_setting.billing_expr'], model.expression, 'saved_billing_expression_mismatch');
  }
  record('Saved pricing expressions match the live catalog');

  stage = 'verify_channel_models';
  for (const group of catalog.groups) {
    const channel = await root.api('/api/channel/' + channelIDs[group.family]);
    assert.equal(channel.models, group.models.join(','), 'saved_channel_models_mismatch_' + group.family);
  }
  record('Each temporary family channel now serves its previewed models');

  stage = 'verify_idempotent_resync';
  const refreshed = data(await call(origin, '/api/fakkah/admin/sidrune/preview', {
    method: 'POST', headers: root.headers, body: { channel_ids: channelIDs },
  }));
  const secondSync = data(await call(origin, '/api/fakkah/admin/sidrune/sync', {
    method: 'POST', headers: root.headers, body: { channel_ids: channelIDs, fingerprint: refreshed.fingerprint },
  }));
  assert.equal(secondSync.model_count, catalog.models.length, 'idempotent_sync_count_mismatch');
  record('Repeating preview and sync is idempotent');
} catch (error) {
  failure = error;
  const reason = typeof error?.message === 'string' ? error.message.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 120) : 'check_failed';
  console.error('FAIL ' + stage + ' ' + reason);
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  if (logHandle) await logHandle.close();
  if (providerKeys && Object.keys(providerKeys).length > 0) {
    const files = [join(temp, 'process.log')];
    for (const name of await readdir(join(temp, 'logs')).catch(() => [])) {
      if (name.endsWith('.log')) files.push(join(temp, 'logs', name));
    }
    for (const path of files) {
      const content = await readFile(path, 'utf8').catch(() => '');
      assert(Object.values(providerKeys).every((key) => !content.includes(key)), 'provider_credential_found_in_gateway_log');
    }
  }
  providerKeys = {};
  await rm(temp, { recursive: true, force: true });
  console.log('Temporary gateway database, channels, and credential copies were removed.');
  console.log((failure ? 'FAIL' : 'PASS') + ' Sidrune catalog integration (' + checks.length + ' checks)');
}

if (failure) process.exitCode = 1;
