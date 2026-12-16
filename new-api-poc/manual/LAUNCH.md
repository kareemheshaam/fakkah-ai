# Fakkah AI launch handoff

## Verified on 2026-12-16

| Environment | Cloudflare version | Neon branch | Access |
| --- | --- | --- | --- |
| [Staging](https://fakkah-newapi-staging.karim-hesham1852.workers.dev/_preview) | `5ced8369-abbd-4bf8-b713-1c4ca9a8a87b` | `cloudflare-preview` | Preview code; registration closed |
| [Production](https://fakkah-newapi-production.karim-hesham1852.workers.dev/_preview) | `29b3dedc-132e-4b4c-a7e4-fb5722a8d413` | `production` | Separate preview code; registration closed |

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
- Source access works under `/source`; on staging, the hosted ZIP matched
  the local SHA-256. The GitHub repository remains private.
- An encrypted production backup was restored to an empty, disposable Neon
  database. The restored root and seven channels were verified; wallet, keys,
  and usage tables were present but empty, as expected before launch. The
  backup contained Neon-specific table options, so plain local PostgreSQL
  was not a compatible restore target. The test branch was removed.

The 48 count describes catalog sync and pricing. A separate direct Sidrune
Chat Completions sweep on December 16 returned at least one usable completion
for 38 of 48 unique model IDs: GPT 9/11, Claude 10/11, DeepSeek 3/3, GLM 3/4,
Kimi 3/5, Gemini 9/9, and Grok 1/5. It used a short test prompt, not customer
data. This is a point-in-time upstream check, not a gateway-wide or uptime
guarantee. Do not advertise the following as tested-working until a retest
passes:

| Family | Did not pass this sweep |
| --- | --- |
| GPT | `gpt-6-sol`, `gpt-6.1-terra` (404) |
| Claude | `claude-sonnet-4-5` (404) |
| GLM | `glm-5.2` (400) |
| Kimi | `kimi-k2.6`, `kimi-k3` (404) |
| Grok | `grok-4.5`, `grok-build`, `grok-composer-2.5-fast` (404); `grok-4.6` (timeout) |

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
- Run `node new-api-poc/manual/check-sidrune-budget.mjs .sidrune_models_keys 5 10`
  on a trusted machine to check all seven keys. The example starts warning
  below 5 units of provider-reported USD credit or at 10 units of provider
  actual daily cost. Tune these thresholds to the operating budget. The
  check uses the lowest remaining credit (the same balance was returned for
  all seven keys in prelaunch checks), and sums distinct key usage; it
  does not recharge, block requests, or assume this is a fiat exchange
  quote. Exit codes: 0 within thresholds, 1 unverified, 2 threshold reached.
  Schedule from an operator-controlled machine or vault-backed runner if
  needed; no generation keys were copied into GitHub for monitoring.

## Before opening customer access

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
