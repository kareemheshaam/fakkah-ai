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
