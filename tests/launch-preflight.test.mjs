import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const config = `
const flags = JSON.parse(process.env.PREFLIGHT_FIXTURE);
const preview = !flags.public;
globalThis.fetch = async (input, opts = {}) => {
  const path = new URL(input).pathname;
  const notFound = () => new Response(null, { status: 404 });
  const header = (name) => new Headers(opts.headers).get(name);
  if (path === '/_health' || path === '/_ops/sidrune-budget') {
    if (!header('Authorization')) return notFound();
    return Response.json(path === '/_health' ? {
      ready: true, models: 48, priced: 48, registration_open: !!flags.register,
      legal_configured: !flags.missing, payment_configured: !flags.missing,
    } : { checked: 7, credit_low: !!flags.low, daily_spend_high: false });
  }
  if (path === '/api/fakkah/internal/sidrune-budget') return notFound();
  if (path === '/_preview') {
    if (!preview) return notFound();
    if (opts.method === 'POST') return new Response(null, { status: 303, headers: { 'Set-Cookie': 'preview=fixture' } });
    return new Response('preview');
  }
  if (preview && !header('Cookie')) return notFound();
  if (path === '/v1/models') return new Response(null, { status: flags.anonymousModels ? 200 : 401 });
  return new Response('site');
};
await import('./new-api-poc/manual/check-launch.mjs');
`

function check(flags, args = []) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', config, '--', 'preflight-fixture', ...args], {
    encoding: 'utf8', timeout: 10_000, env: {
      ...process.env, FAKKAH_PREVIEW_CODE: 'preview-fixture', FAKKAH_MONITOR_TOKEN: '0'.repeat(64),
      PREFLIGHT_FIXTURE: JSON.stringify(flags),
    },
  })
  assert.ifError(r.error)
  return r
}

test('preview preflight reports both owner settings and current budget warning', () => {
  const result = check({ missing: true, low: true })
  assert.equal(result.status, 2, result.stderr)
  const body = JSON.parse(result.stdout)
  assert.equal(body.mode, 'preview')
  assert.equal(body.paymentConfigured, false)
  assert.equal(body.legalConfigured, false)
  assert.equal(body.providerCreditLow, true)
})

test('invite-only preflight requires public reachability, locked signup and API authentication', () => {
  const args = ['--invite-only']
  const passed = check({ public: true }, args)
  assert.equal(passed.status, 0, passed.stderr)
  assert.equal(JSON.parse(passed.stdout).mode, 'invite-only')
  for (const flags of [{}, { public: true, register: true }, { public: true, anonymousModels: true }]) {
    const failed = check(flags, args)
    assert.equal(failed.status, 1, failed.stderr)
  }
})
