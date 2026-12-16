# Fakkah AI Cloudflare deployment and manual wallet

This is the Fakkah modification to New API v1.0.0-rc.52, pinned to commit
04dfcbb7128982d78b63a2ecb15f6d20c7305f44. The current deployment path is
Cloudflare Workers with a Durable Object Container and Neon PostgreSQL. The
GitHub repository can remain private; the running service provides a
corresponding-source page and downloadable source archive at /source.

Staging and production are deployed separately and both run behind preview
codes. Public registration stays closed until the remaining launch checks are
complete. See [the launch handoff](LAUNCH.md). Do not use the production
database for staging or destructive acceptance tests.

## Customer workflow

1. Customers request a USD top-up in Wallet. The app creates a pending order;
   payment is handled outside the app.
2. An administrator verifies the transfer. Full confirmation credits the
   requested amount automatically. If less arrived, the administrator records
   only the received amount and approves a partial credit.
3. Each customer receives one managed Fakkah API key and can rotate it. The
   provider channel keys stay in New API and are never returned to customers.
4. Wallet balance and request charges are handled by New API. The catalog
   imports token-priced models from the seven Sidrune groups and applies the
   agreed 30% markup over provider cost. Image and video models are excluded.

Online payment processing and customer-facing payment instructions are not
configured yet. The application refuses new top-ups until an administrator
saves payment instructions and a support contact.

## Build and local checks (PowerShell)

Install Git, Go 1.26.10, Bun 1.4.4, Node 22 or later, and Docker with a Linux
engine. From the project root:

    pwsh -File .\new-api-poc\manual\build.ps1
    $exe = (Resolve-Path .\new-api-poc\.local\fakkah-manual.exe).Path
    node .\new-api-poc\manual\verify.mjs $exe
    node .\new-api-poc\manual\verify-sidrune-catalog.mjs $exe
    npm run typecheck
    npm test
    npm run check:bundle

The build downloads the pinned upstream source to the ignored
new-api-poc/.local/manual-source directory, applies new-api.patch, builds the
web assets, and creates the local binary. The catalog verifier calls only the
provider model-list and pricing endpoints; it does not generate a completion.

For an isolated PostgreSQL/Redis test of a local patched image, run
`node new-api-poc/manual/verify-compose.mjs <local-patched-image-reference>`.
It starts a new random-named Compose project on an internal bridge with no
published ports and uses only generated credentials and a mock provider. It
exercises a gateway/cache restart and removes its own containers and volumes
afterwards. The ignored output directory retains logs and test results; do
not commit the raw directory. See [the verified image result](../evidence/compose-patched.json).

## Cloudflare staging

The Wrangler file wrangler.newapi-staging.jsonc builds the container image
from the pinned source and publishes the corresponding-source archive as a
Worker asset. It uses a dedicated Durable Object namespace for the active
container handler. The old container class remains only for rollback.

Configure these Worker secrets from a dedicated, non-production Neon branch:

- SQL_DSN: PostgreSQL connection string for the isolated staging branch.
- SESSION_SECRET and CRYPTO_SECRET: independently generated random secrets.
- PREVIEW_TOKEN: a long random preview code. It gates all staging app routes.

Set them with Wrangler's interactive secret prompt, for example:

    npx wrangler secret put SQL_DSN --config wrangler.newapi-staging.jsonc
    npx wrangler secret put SESSION_SECRET --config wrangler.newapi-staging.jsonc
    npx wrangler secret put CRYPTO_SECRET --config wrangler.newapi-staging.jsonc
    npx wrangler secret put PREVIEW_TOKEN --config wrangler.newapi-staging.jsonc

The Worker config supplies SESSION_COOKIE_TRUSTED_URL and NODE_NAME. Never put
secret values in Wrangler vars, source control, build arguments, or logs. Before
starting the container, verify SQL_DSN points at the staging branch. New API
runs database migrations during startup.

Build the downloadable source archive and deploy staging with:

    npm run deploy:newapi:staging

Open /_preview on the workers.dev host, enter the preview code, then complete
New API setup and create the root administrator. Keep customer registration
disabled. Add the seven Sidrune channels using cn.sidrune.ai, preview the live
catalog, verify its prices, then apply it. Configure payment instructions and
a support contact only when they are ready for the staging acceptance run.

The production Wrangler file also defaults to preview mode. Bootstrap only
behind a separate production preview token, on its own Neon database with
independent session and crypto secrets. Switch ACCESS_MODE to public in the
production file only after setup and launch checks are complete. Production
database migrations must not be tested by pointing staging at production.

## Data protection and launch gates

The staging database is disposable and contains test data only. Before
accepting customer balances, configure backups for the production Neon branch
using the selected Neon plan or a separate private backup store, then restore
one backup into a new empty branch and verify users, wallet ledger, top-up
orders, API key, channels, and usage history. The optional OCI backup scripts
in this directory are not part of the Cloudflare deployment and are not
configured.

Keep registration closed until the production secret set and database are
verified, all seven Sidrune channels and their published prices are checked,
payment instructions and support contact are saved, and backup/restore and
request billing have passed on the production-shaped environment. Start with
invite-only access and monitor Cloudflare, Neon, and Sidrune usage.

## Sidrune model catalog

Create seven OpenAI-compatible New API channels, one for each family in
`.sidrune_models_keys`: GPT, Claude, DeepSeek, GLM, Kimi, Gemini, and Grok. Use
`https://cn.sidrune.ai` as the base URL. In **Wallet → AI model catalog**, enter
the seven distinct channel IDs, preview the enabled models and the current
Model Plaza prices, then apply the catalog. The selected groups are
**GPT-Pro优选**, **Claude-Kiro**, **Deepseek**, **GLM**, **Kimi**, **Gemini-逆**,
and **Grok**.

Preview and sync are root-only and make no generation request. The server
checks every channel's provider URL, reads each key's enabled model list, and
matches it to that family's public allowlist and group prices. Image- and
video-billed models are excluded. Token prices include the group's live
multiplier, separate input/output/cache rates, and a customer price equal to
provider cost × 1.30 (a 30% markup over cost). When a model name exists in more
than one family, the catalog uses the highest provider rate for each usage
type. Models without a usable token price are omitted. Preview again before
syncing to pick up Sidrune changes.

Provider keys are read only from the configured channels on the server and are
never included in preview output or customer-facing model lists. Add payment
instructions and a support contact in the same admin area before accepting
top-up requests.

### Historical GPT-only smoke check

The earlier disposable check in [sidrune-results.json](sidrune-results.json)
used one GPT key and a 20% gross-margin price. It was run before the current
seven-family catalog and 30% markup were selected; its recorded prices are
historical and do not describe the current customer price. The original script
requires `--confirm-one-billable-call` because its final streaming request is
billable. Do not use that historical script to apply the current catalog.

The synthetic manual workflow passed on SQLite 3.50.4, PostgreSQL 17.10 with
Redis 7.4.9, and MySQL 8.4.7 with Redis 7.4.9. On December 15, 2026, the same
wallet, managed-key, and restart flow also passed against a fresh Neon
PostgreSQL 18 staging database with Redis disabled. That run additionally
asserted that neither the customer dashboard logs nor API-key usage logs expose
an internal channel ID. Each run used a fresh database and confirmed the
wallet, settled orders, and managed key remained available after restart. The
three earlier databases were also created first by stock `v1.0.0-rc.52`, then
opened by the patched build; existing admin and customer accounts and customer
balance persisted. The tests cover full and partial settlement,
duplicate/concurrent settlement, zero and insufficient wallet rejection before
upstream submission, concurrent relay reservation, key rotation, streaming,
and usage reconciliation. See [database-results.json](database-results.json).
Existing stock customers are not automatically provisioned Fakkah managed
relay keys. The focused stock controller log-export tests still have an
inconclusive Windows SQLite cleanup failure (`audit.db` remained locked); the
manual gateway routes passed end to end.

## Behavior and remaining work

- `FAKKAH_MANUAL_MODE=true` is set by the harness and the container wrapper. Use a fresh, dedicated
  database, not the stock routing database or a production one. In-place
  customer/token migration and account role changes on an existing installation
  are out of scope. The stock schema upgrade was tested, but existing stock
  customers do not automatically receive a Fakkah managed relay key. Do not toggle
  the mode off on a DB created for this workflow. Staff is any enabled New API
  admin/root. Payment review, settlement, and catalog synchronization are
  restricted to the root account.
- Amounts are persisted as integer USD cents (1–100000). Settlement commits a
  conditional pending-to-settled transition and New API wallet credit together,
  and uses a unique transfer reference. Exact replays return the saved receipt;
  conflicting attempts do not credit. Order history is owner-scoped; transfer
  references are only displayed in the review view.
- Wallet and usage are from New API, not a second balance. Managed tokens have
  no separate spend limit. Customer OpenAI Chat Completions uses wallet-only
  preflight and New API's normal estimated reservation and final settlement.
  The balance is not guaranteed never to exceed the request estimate.
- Rotation updates the same token row. Authentication reads the primary DB
  instead of trusting old token metadata cached in Redis; already accepted
  requests can finish. SQLite, MySQL with Redis, PostgreSQL with Redis, and
  Neon PostgreSQL without Redis passed the single-instance workflow. Multi-node
  rotation and cache-failure behavior remain production acceptance tests.
- The original New API UI attribution and visible repository link are kept.
  The PoC is AGPL-3.0 with the upstream additional NOTICE terms; retain
  `LICENSE`, `NOTICE`, and `THIRD-PARTY-LICENSES.md`. Before making a
  modified service accessible remotely, provide a prominent link to the exact
  corresponding source and build/install material as required by AGPL §13.
  See the stock [licensing report](../REPORT.md).

