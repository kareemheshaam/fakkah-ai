# Fakkah AI launch handoff

## Verified on 2026-12-16

| Environment | Cloudflare version | Neon branch | Access |
| --- | --- | --- | --- |
| [Staging](https://fakkah-newapi-staging.karim-hesham1852.workers.dev/_preview) | `7008087a-b2e9-4808-ab84-9f22c1d90c78` | `cloudflare-preview` | Preview code; registration closed |
| [Production](https://fakkah-newapi-production.karim-hesham1852.workers.dev/_preview) | `99556550-4ee6-4780-a685-a73460a165eb` | `production` | Separate preview code; registration closed |

- Both Workers run the patched New API container. PostgreSQL keeps data when
  a container stops. The old D1 prototype is not the customer gateway.
- The production root account and seven channel families are initialized.
  Production pricing lists 48 token-priced model IDs with a 30% markup
  (provider cost × 1.30), not a 30% gross margin. Image and video models are
  excluded. The customer API tested here is OpenAI-compatible Chat Completions.
- Staging tests covered a synthetic $10 top-up, replay without double credit,
  a real `gpt-5.6-luna` streaming request, wallet debit, usage visibility, and
  revoking the previous key on rotation. The test user was removed and payment
  settings restored. Partial settlement and pre-upstream balance rejection
  were covered by the local fixture tests.
- Source access works under `/source`; on staging, the hosted ZIP matched
  the local SHA-256. The GitHub repository remains private.
- An encrypted production backup was restored to an empty, disposable Neon
  database. The restored root and seven channels were verified; wallet, keys,
  and usage tables were present but empty, as expected before launch. The
  backup contained Neon-specific table options, so plain local PostgreSQL
  was not a compatible restore target. The test branch was removed.

The 48 count describes catalog sync and pricing, not successful generation for
every model. Fresh direct Sidrune checks returned 200 for `gemini-3.5-flash`
and 404 for `claude-sonnet-4-5`, `grok-4.5`, and `kimi-k2.6`. Ask Sidrune
to resolve persistent errors or exclude those model IDs from the public offer
before advertising. Do not expect preview/sync to health-check completions.

## Before opening customer access

1. In production, sign in as root from the preview page. Enroll MFA or a
   passkey; retain recovery credentials securely. Never reuse staging secrets.
2. In **Wallet → Payment settings**, save the real transfer instructions and
   support contact. Verify what a paying customer sees. Record the currency,
   any FX rule, how short/extra transfers are handled, and support hours.
   Leave test transfer details out of production.
3. Decide which models are advertised based on successful representative
   completion checks. Review the terms and privacy notice, including that
   prompts are forwarded to the provider. The app does not collect payment
   online. Do not advertise guaranteed uptime or model availability.
4. Set up recurring, encrypted backups in a private off-device destination
   and verify key recovery independently of the workstation. The one-time
   backup and Neon point-in-time recovery (six hours at verification) do
   not replace this. Set up availability, provider-credit, and spend alerts.
5. Start with invited customers. Keep registration closed until payment,
   support, billing, and model availability are accepted. When ready to go
   public, change only production `ACCESS_MODE` to `public`, confirm setup
   remains complete and `/source` is reachable, and separately decide whether
   to enable registration in New API. The existing workers.dev hostname has
   HTTPS; if using a custom domain, add its exact HTTPS origin to
   `SESSION_COOKIE_TRUSTED_URL` and verify login again before marketing it.

If something goes wrong after opening, set production `ACCESS_MODE` back to
`preview` and disable registration. Preserve the production database and
review the failure before changing or rolling back the schema.
