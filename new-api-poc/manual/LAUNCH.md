# Fakkah AI launch handoff

## Verified on 2026-12-16

| Environment | Cloudflare version | Neon branch | Access |
| --- | --- | --- | --- |
| [Staging](https://fakkah-newapi-staging.karim-hesham1852.workers.dev/_preview) | `194b3745-911c-4a05-8e0f-b073cd196c41` | `cloudflare-preview` | Preview code; registration closed |
| [Production](https://fakkah-newapi-production.karim-hesham1852.workers.dev/_preview) | `0e3ccd5c-d28a-42f3-9ab1-ad8d0aaf1888` | `production` | Separate preview code; registration closed |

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
- A second staging acceptance pass covered wallet debit and usage logging
  on one real completion from each of the seven model families, plus replay
  protection and key rotation. The disposable buyer was deleted and payment
  settings restored.
- Hosted partial settlement of an $8 receipt against a $10 order credited
  exactly $8, stayed at $8 on replay, and rejected another settlement.
  A zero-balance request got 403, and creating a top-up with missing
  payment settings got 503. The disposable buyer was removed.
- The local signup test verified that incomplete launch settings block
  registration, complete settings allow it, and existing customer sign-in
  still works. Hosted staging also rejected the premature enable attempt.
- The private Cloudflare container was recording the internal proxy address.
  A signed edge-to-container handoff now supplies the validated client IP
  for rate limits and audit records. A staging login audit verified the change
  and ignored client-supplied forwarding headers. Review this trust boundary
  before changing the hostname or putting another Worker in front.
- In one staging GPT Luna sample, the provider-reported cost was
  0.000031104 USD and the wallet debit was 0.000040 USD (1.286×;
  the 1.30× target falls within the wallet's quota-unit precision here).
  This is not an all-model margin audit.
- Source access works under `/source`; on staging, the hosted ZIP matched
  the local SHA-256. The GitHub repository remains private.
- An encrypted production backup was restored to an empty, disposable Neon
  database. The restored root and seven channels were verified; wallet, keys,
  and usage tables were present but empty, as expected before launch. The
  backup contained Neon-specific table options, so plain local PostgreSQL
  was not a compatible restore target. The test branch was removed.
- The exact production container image separately passed the [synthetic Docker
  acceptance suite](../evidence/compose-patched.json) with PostgreSQL and Redis,
  including replay protection, concurrent quota reservation, hiding channel IDs
  and a restart. This does not replace hosted checks or production recovery.

The 48 count describes catalog sync and pricing. A December 16 staging
Chat Completions sweep and targeted retests verified a response and recorded
usage/debit for **41 of 48** model IDs: GPT 11/11, Claude 10/11, DeepSeek 3/3,
GLM 3/4, Kimi 3/5, Gemini 9/9, and Grok 2/5. The original direct Sidrune
sweep verified 38. Subsequent hosted retests passed for `grok-4.6`,
`gpt-6-sol`, and `gpt-6.1-terra`. Only synthetic prompts
were used. This is not an uptime guarantee. Do not advertise the following
as tested-working until a retest passes:

| Family | Did not pass this sweep |
| --- | --- |
| Claude | `claude-sonnet-4-5` (404) |
| GLM | `glm-5.2` (400) |
| Kimi | `kimi-k2.6` (404), `kimi-k3` (400/404) |
| Grok | `grok-4.5`, `grok-build`, `grok-composer-2.5-fast` (404) |

All catalog entries remain available in the private preview. Preview/sync
does not health-check generation and should not be treated as publish approval.

## Scheduled backups

The default-branch [backup workflow](../../.github/workflows/neon-backup.yml)
is scheduled twice daily (02:27 and 14:27 UTC) and can be run manually in
GitHub Actions. It uses a dedicated read-only Neon account, streams the dump
through GnuPG using only a public key, and uploads the encrypted file plus a
SHA-256 checksum as a private artifact for 14 days. GitHub may delay scheduled
runs. Review failed or missed backups before holding customer balances.
The first [manual workflow run](https://github.com/kareemheshaam/fakkah-ai/actions/runs/49685055018)
produced a 30,184-byte encrypted dump. Its checksum matched, and the actual
workflow artifact was restored into an empty database on a temporary Neon
branch: one root, seven active channels, and all three top-up, key, and usage
tables. The temporary branch was deleted. This verifies recovery, not the
scheduled trigger.

Download a backup artifact from a successful run. Verify the included
checksum against the encrypted file before decryption. Import the
passphrase-protected recovery key into a trusted local GnuPG keyring. For a
restore, use PostgreSQL 18 tools and a distinct, empty Neon database (never
the production DSN). With Bash and the restore DSN already in the
`FAKKAH_RESTORE_DSN` environment variable:

```bash
set -o pipefail
sha256sum --check fakkah-neon-YYYYMMDDTHHMMSSZ.dump.gpg.sha256
gpg --decrypt fakkah-neon-YYYYMMDDTHHMMSSZ.dump.gpg |
  pg_restore --no-owner --no-acl --single-transaction --dbname="$FAKKAH_RESTORE_DSN"
```

Keep the recovery-key export and its passphrase separately in a secure
off-device location; do not store them in GitHub. The current passphrase
copy is Windows-user-bound and is not itself an off-device recovery method.

## Operational checks

- The private [production health workflow](../../.github/workflows/production-health.yml)
  is scheduled every two hours at minute 43 UTC. It uses a dedicated
  Worker secret (`HEALTHCHECK_TOKEN`), not a preview code or an admin
  credential. `/_health` returns a small readiness and pricing summary;
  it is not a provider-generation or payment test. Configure GitHub Actions
  failure notifications for the operator and co-owner, as applicable.
  The first [manual probe](https://github.com/kareemheshaam/fakkah-ai/actions/runs/49686977490)
  succeeded. Check an actual scheduled run separately.
- The same workflow monitors the private Sidrune credit and spend check
  independently of gateway health. New API calls Sidrune's read-only usage
  endpoint with its existing channel keys; the monitor gets only a count and
  alert flags. Alerts fire below 5 units of provider-reported USD credit or
  at 10 units of provider-reported daily actual cost. The check takes the
  lowest of the seven reported balances and sums distinct key usage.
  Unverified observations also alert. This does not recharge, automatically
  block requests, or establish a fiat exchange quote. Staging and production
  both returned seven observations. A subsequent check confirmed low credit
  in production and from a separate local Sidrune check. Review the current
  provider balance before taking customer funds.
  If replacing a channel, update that environment's
  `SIDRUNE_BUDGET_CHANNEL_IDS` and bump `CONTAINER_REVISION`; rotations
  on an existing channel do not need a monitor redeploy. The local fallback
  is `node new-api-poc/manual/check-sidrune-budget.mjs .sidrune_models_keys 5 10`.

## Before opening customer access

Run `node new-api-poc/manual/check-launch.mjs` with `FAKKAH_MONITOR_TOKEN`
and `FAKKAH_PREVIEW_CODE` supplied locally from the production secret store
(do not enter them into chat or commit them). The read-only preview preflight
checks routing, pricing, provider budget, registration and legal flags. It
exits 2 if payment/support or policies are missing or the provider budget
has an active warning. It only sees whether settings exist; manually verify the actual financial instructions,
MFA, recovery-key custody, and consumer compliance.

1. In production, sign in as root from the preview page. Enroll MFA or a
   passkey; retain recovery credentials securely. Never reuse staging secrets.
2. In **Wallet → Payment settings**, save the real transfer instructions and
   support contact. Verify what a paying customer sees. Record the currency,
   any FX rule, how short/extra transfers are handled, and support hours.
   Leave test transfer details out of production.
3. Decide which models are advertised based on successful representative
   completion checks. Review the [terms and privacy drafts](CUSTOMER-POLICIES.md), including that
   prompts are forwarded to the provider. The app does not collect payment
   online. Do not advertise guaranteed uptime or model availability.
4. Confirm a recent successful scheduled backup and secure the recovery key
   and passphrase independently of the workstation. Neon point-in-time
   recovery was six hours at verification. Set up availability,
   provider-credit, and spend alerts.
5. Start with invited customers. After steps 1–4, change production
   `ACCESS_MODE` to `public` but leave self-registration off. Run the preflight
   again with `--invite-only` before sending invites. The site is then
   reachable without a preview code, but customers need their invited
   account and Fakkah API key. The [Worker access regression test](../../tests/newapi-access.test.mjs)
   verifies both modes with local bindings; it is not evidence that the hosted
   production URL has been opened or verified in invite-only mode. Decide separately whether to enable open
   registration after the pilot passes. The existing workers.dev hostname has
   HTTPS; if using a custom domain, add its exact HTTPS origin to
   `SESSION_COOKIE_TRUSTED_URL` and verify login again before marketing it.

In Fakkah manual mode, New API refuses to enable self-registration until
payment instructions, support contact, a user agreement, and a privacy
policy are present. Password, OAuth, and WeChat account creation all
check live readiness; existing accounts can still sign in and staff can
still create invited accounts. This does not itself change Cloudflare's
preview mode or validate the contents of the configured documents.
See [first-customer copy and acceptance steps](FIRST-CUSTOMERS.md) for the
pilot after the release gates pass.

If something goes wrong after opening, set production `ACCESS_MODE` back to
`preview` and disable registration. Preserve the production database and
review the failure before changing or rolling back the schema.

For container image changes, bump `CONTAINER_REVISION` in the target
Wrangler config. This uses a fresh named Durable Object so requests don't
keep reaching an already-running previous image. Do not change the Neon
branch or secrets as part of an image rollout. Verify a release-specific
UI feature as well as health in staging before promoting the image.
