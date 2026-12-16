import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// Exercise the real Worker fetch handler without discovering or starting a container.
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { shortCircuit: true, url: 'data:text/javascript,export class DurableObject {}' }
  if (specifier === '@cloudflare/containers') return { shortCircuit: true, url: 'data:text/javascript,export class Container {}' }
  return next(specifier, context)
} })
const { default: worker } = await import('../apps/newapi-staging/src/index.ts')
hooks.deregister()

const origin = 'https://gateway.example.test'
const preview = 'fixture-preview'
const monitor = 'Bearer fixture-monitor'
const previewSession = `fakkah_newapi_preview=${preview}`

function fixture(mode, flags = {}) {
  const forwarded = []
  const assets = []
  const env = {
    ACCESS_MODE: mode,
    PREVIEW_TOKEN: flags.noPreviewToken ? undefined : preview,
    HEALTHCHECK_TOKEN: 'fixture-monitor',
    CONTAINER_REVISION: 'fixture-release',
    SESSION_COOKIE_TRUSTED_URL: origin,
    SESSION_SECRET: 'fixture-session',
    NEW_API_CONTAINER_DURABLE: { getByName(name) {
      assert.equal(name, 'fakkah-newapi-fixture-release')
      return { async fetch(request) {
        const path = new URL(request.url).pathname
        forwarded.push({ path, headers: request.headers })
        if (path === '/api/status') return Response.json({ success: true, data: {
          setup: true, fakkah_manual_mode: true, register_enabled: !!flags.register,
          user_agreement_enabled: true, privacy_policy_enabled: true, fakkah_payment_configured: true,
        } })
        if (path === '/api/pricing') return Response.json({ success: true, data: [
          { model_name: 'fixture-model', billing_mode: 'tiered_expr', billing_expr: 'fixture-expression' },
        ] })
        if (path === '/api/fakkah/internal/sidrune-budget') {
          assert.equal(request.headers.get('Authorization'), monitor)
          return Response.json({ checked: 7, credit_low: false, daily_spend_high: false, private_value: 'omit me' })
        }
        if (path === '/v1/models') return request.headers.get('Authorization') === 'Bearer fixture-customer'
          ? Response.json({ data: [{ id: 'fixture-model' }] }) : new Response(null, { status: 401 })
        return new Response('fixture-site')
      } }
    } },
    SOURCE_ASSETS: { async fetch(request) {
      assets.push(request)
      return new Response(request.method === 'HEAD' ? null : 'fixture-source')
    } },
  }
  const call = (path, options) => worker.fetch(new Request(origin + path, options), env)
  return { call, forwarded, assets }
}

test('preview requires its own session and never sends it to the container', async () => {
  const { call, forwarded, assets } = fixture('preview')
  for (const path of ['/', '/pricing', '/source.zip', '/v1/models']) assert.equal((await call(path)).status, 404)
  assert.equal(forwarded.length + assets.length, 0)
  assert.equal((await call('/_preview')).status, 200)
  const submit = (code, site = origin) => call('/_preview', { method: 'POST', headers: { Origin: site }, body: new URLSearchParams({ code }) })
  assert.equal((await submit(preview, 'https://other.example.test')).status, 403)
  assert.equal((await submit('incorrect')).status, 401)
  const accepted = await submit(preview)
  assert.equal(accepted.status, 303)
  assert.match(accepted.headers.get('Set-Cookie'), /Secure; HttpOnly; SameSite=Strict/)
  const headers = { Cookie: `customer_session=fixture; ${previewSession}` }
  assert.equal((await call('/', { headers })).status, 200)
  assert.equal(forwarded[0].headers.get('Cookie'), 'customer_session=fixture')
  assert.equal((await call('/source.zip', { headers })).headers.get('Cache-Control'), 'private, no-store')
  assert.equal(assets[0].headers.get('Cookie'), null)
  assert.equal((await fixture('preview', { noPreviewToken: true }).call('/_preview')).status, 404)
  assert.equal((await fixture('unknown').call('/')).status, 404)
})

test('public Worker serves the site and source without granting relay or monitor access', async () => {
  const { call, forwarded, assets } = fixture('public')
  assert.equal((await call('/_preview')).status, 404)
  const site = await call('/', { headers: { Cookie: previewSession } })
  assert.equal(await site.text(), 'fixture-site')
  assert.equal(forwarded[0].headers.get('Cookie'), null)
  assert.match(site.headers.get('Link'), /\/source/)
  const source = await call('/source')
  assert.match(await source.text(), /\/source.zip/)
  const zip = await call('/source.zip', { method: 'HEAD' })
  assert.match(zip.headers.get('Content-Disposition'), /fakkah-ai-source.zip/)
  assert.equal(assets[0].method, 'HEAD')
  assert.equal((await call('/v1/models')).status, 401)
  assert.equal((await call('/v1/models', { headers: { Authorization: 'Bearer fixture-customer' } })).status, 200)
  for (const path of ['/_health', '/_ops/sidrune-budget', '/api/fakkah/internal/sidrune-budget']) {
    assert.equal((await call(path)).status, 404)
    assert.equal((await call(path, { headers: { Authorization: 'Bearer fixture-customer' } })).status, 404)
  }
  assert.equal((await call('/api/fakkah/internal/sidrune-budget', { headers: { Authorization: monitor } })).status, 404)
})

test('private monitor gets pricing and budget summaries, and preview reports open registration as unready', async () => {
  const { call } = fixture('public')
  const authorized = { headers: { Authorization: monitor } }
  const health = await call('/_health', authorized)
  assert.equal(health.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await health.json(), { ready: true, models: 1, priced: 1,
    registration_open: false, legal_configured: true, payment_configured: true })
  assert.deepEqual(await (await call('/_ops/sidrune-budget', authorized)).json(), {
    checked: 7, credit_low: false, daily_spend_high: false,
  })
  assert.equal((await call('/_ops/sidrune-budget', { method: 'POST', ...authorized })).status, 404)
  assert.equal((await fixture('preview', { register: true }).call('/_health', authorized)).status, 503)
})
