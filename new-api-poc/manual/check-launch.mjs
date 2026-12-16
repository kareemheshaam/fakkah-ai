// Read-only launch preflight. Do not use an administrator password/token.
import assert from 'node:assert/strict'

const origin = 'https://fakkah-newapi-production.karim-hesham1852.workers.dev'
const token = process.env.FAKKAH_MONITOR_TOKEN
const preview = process.env.FAKKAH_PREVIEW_CODE
const args = process.argv.slice(2)
const inviteOnly = args.length === 1 && args[0] === '--invite-only'

async function main() {
  assert(args.length === 0 || inviteOnly, 'Usage: node check-launch.mjs [--invite-only]')
  assert.match(token ?? '', /^[a-f0-9]{64}$/, 'Set FAKKAH_MONITOR_TOKEN from the production secret store')
  if (!inviteOnly) assert(preview, 'Set FAKKAH_PREVIEW_CODE from the production secret store')
  const call = (path, options) => fetch(origin + path, {
    redirect: 'manual', signal: AbortSignal.timeout(210_000), ...options,
  })
  const privatePaths = ['/_health', '/_ops/sidrune-budget', '/api/fakkah/internal/sidrune-budget']
  privatePaths.push(...(inviteOnly ? ['/_preview'] : ['/', '/pricing', '/source.zip', '/api/status']))
  for (const path of privatePaths) {
    const response = await call(path)
    assert.equal(response.status, 404, 'Unexpected anonymous status for ' + path)
    await response.body?.cancel()
  }
  const probe = await call('/_health', { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(probe.status, 200, 'Technical check failed')
  const health = await probe.json()
  assert(health.ready && health.models > 0 && health.models === health.priced)
  assert.equal(health.registration_open, false, 'Registration must be closed at preflight')
  const budgetProbe = await call('/_ops/sidrune-budget', { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(budgetProbe.status, 200, 'Provider credit/spend could not be verified')
  const budget = await budgetProbe.json()
  assert.equal(budget.checked, 7, 'Missing provider channel observations')
  assert.equal(typeof budget.credit_low, 'boolean', 'Provider credit warning is missing')
  assert.equal(typeof budget.daily_spend_high, 'boolean', 'Provider spend warning is missing')
  let get = call
  if (!inviteOnly) {
    const entry = await call('/_preview', {
      method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ code: preview }),
    })
    assert.equal(entry.status, 303, 'Preview entry failed')
    const cookie = entry.headers.get('set-cookie')?.split(';')[0]
    assert(cookie, 'Missing preview session')
    get = (path) => call(path, { headers: { Cookie: cookie } })
  }
  for (const path of ['/', '/pricing', '/guide', '/source', '/source.zip', '/user-agreement', '/privacy-policy']) {
    const response = await get(path)
    assert.equal(response.status, 200, 'Required route not reachable: ' + path)
    await response.body?.cancel()
  }
  if (inviteOnly) {
    const anonymous = await call('/v1/models')
    assert([401, 403].includes(anonymous.status), 'Model API must require a customer key')
    await anonymous.body?.cancel()
  }
  console.log(JSON.stringify({
    technical: 'pass',
    mode: inviteOnly ? 'invite-only' : 'preview',
    models: health.models,
    providerChannelsChecked: budget.checked,
    providerCreditLow: budget.credit_low,
    providerDailySpendHigh: budget.daily_spend_high,
    registrationOpen: health.registration_open,
    legalConfigured: health.legal_configured,
    paymentConfigured: health.payment_configured,
    paymentAndSupport: 'verify instructions manually in Wallet → Payment settings',
    ownerSecurityAndRecovery: 'verify separately before launch',
  }))
  if (health.legal_configured !== true || health.payment_configured !== true || budget.credit_low || budget.daily_spend_high) process.exitCode = 2
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Launch preflight failed')
  process.exitCode = 1
})
