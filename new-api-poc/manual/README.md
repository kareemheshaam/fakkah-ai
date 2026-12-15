# Fakkah AI manual wallet + one relay key (local PoC)

This is a small AGPL modification to New API `v1.0.0-rc.52` at
`04dfcbb7128982d78b63a2ecb15f6d20c7305f44`. It is separate from Phase 1 and
from the stock New API Type 60 routing demo. **Synthetic, loopback-only; do not
deploy publicly or use real payment credentials. The optional local Sidrune
smoke script reads the provider credential only for that isolated run.**

## Workflow

1. A customer opens **Wallet**, enters a requested USD amount, and gets a
   pending order number. The transfer itself is outside the app. The PoC does
   not include bank details, proof uploads, a currency-conversion workflow or
   online payment processing.
2. Staff opens **Wallet → Manual payment review** and verifies the payment
   against the actual transfer before entering its reference. **Confirm
   payment** takes the amount from the saved order—there is no balance override
   or amount field for full confirmation. Checking **The transfer arrived
   short** exposes a separate **Approve partial amount** action and credits
   only the received amount (it must be positive and below the request).
3. Both actions close the order. Use a new order for a later transfer; refunds,
   overpayments and split payments against the same order are not handled.
   References use a single case-insensitive namespace (trimmed and uppercase).
4. New customer accounts start at zero and receive one managed relay token in
   the account-creation transaction. From **API Keys**, customers can reveal,
   copy and rotate it. Reveal and rotation use distinct, single-use,
   session-bound New API verification proofs. Stock relay-key endpoints are
   staff-only in this mode. Dashboard access credentials are separate from
   relay keys. Staff keeps the stock key tools for staff accounts.

## Build and test (PowerShell, Windows)

Install Git, Go (the upstream module selects Go 1.26.10), Bun 1.4.4, and Node
22+ (verified with Node 26). From the project root:

```powershell
pwsh -File .\new-api-poc\manual\build.ps1
$exe = (Resolve-Path .\new-api-poc\.local\fakkah-manual.exe).Path
node .\new-api-poc\manual\verify.mjs $exe
```

If Bun is not on PATH, pass its executable as `-Bun C:\path\to\bun.exe`.
The build downloads pinned sources into the ignored
`new-api-poc/.local/manual-source`, applies [new-api.patch](new-api.patch),
checks and builds the web assets, and builds the Windows binary. It retains
the upstream license and notices alongside the local artifacts.

## Launch package and production boundary

The supported path for this product is the patched New API manual-wallet
build. The separate Cloudflare Worker in the repository root is mock-only and
does not route to Sidrune or implement customer wallets. The pinned New API
base is `v1.0.0-rc.52`; treat this package as a **closed, invite-only pilot**
until a production-supported upstream base and the remaining launch gates are
approved.

Build and verify the local Linux image (this does not publish or deploy it):

```powershell
pwsh -File .\manual\build.ps1 -Bun 'C:\path\to\bun.exe'
node .\manual\verify.mjs (Resolve-Path .\.local\fakkah-manual.exe).Path
pwsh -File .\manual\build-image.ps1
docker image inspect fakkah/new-api-manual:v1.0.0-rc.52-fakkah-manual --format '{{.Os}}/{{.Architecture}} {{.Id}}'
```

The image above is `linux/amd64`. For a temporary no-server-cost pilot, OCI
Always Free includes Ampere A1 ARM compute (up to 2 OCPUs and 12 GB RAM under
the current free limits), so build an ARM64 image before transferring it:

```powershell
pwsh -File .\manual\build-image.ps1 -Platform linux/arm64
docker image inspect fakkah/new-api-manual:v1.0.0-rc.52-fakkah-manual --format '{{.Os}}/{{.Architecture}} {{.Id}}'
```

OCI signup requires payment-card verification, ARM capacity can be unavailable,
and Always Free instances may be reclaimed when idle. A purchased domain is not
required for a temporary pilot: assign the VM a public IPv4 address and set
`PUBLIC_DOMAIN` to that address. The pinned Caddy 2.11.9 configuration requests
a short-lived Let's Encrypt IP certificate and renews it automatically; keep
ports 80 and 443 reachable. The URL will be an IP address rather than a branded
domain. Treat this free-tier setup as an invite-only pilot and keep encrypted
database backups outside the VM.

`compose.production.yaml` provides Caddy-managed HTTPS, Redis on a private
network, the permanent Neon PostgreSQL branch, secure session cookies, and a
root-only trusted-proxy address. From the linked project, pull the direct
production connection string without printing it:

```powershell
neon env pull --branch production --file manual/.env.production --env DATABASE_URL_UNPOOLED
```

Then set `PUBLIC_DOMAIN` to the VM's public IPv4 address and add separate random
32-byte hex values for `REDIS_PASSWORD`, `SESSION_SECRET`, and `CRYPTO_SECRET`
to that ignored file.
The compose file reads `DATABASE_URL_UNPOOLED`, the variable name Neon writes.
Keep the file out of Git and readable only by the deployment operator. Never
use the expiring `newapi-staging` branch for live customer data. Initially
allow only SSH from the administrator's current IP. Keep public ports 80 and
443 closed until the root account is initialized. Transfer the built image
through a private registry or `docker save`/`docker load`; the local image tag
is not published automatically.

The deployment commands below assume the current directory is the root of the
New API checkout, with the `manual/` directory inside it.

On the VM, start the gateway and Redis with the bootstrap overlay. It publishes
the app only on loopback, so the setup wizard cannot be claimed from the
internet. The temporary non-secure cookie is safe only through the encrypted
SSH tunnel below; do not expose port 3000 publicly.

```sh
docker compose --env-file manual/.env.production -f manual/compose.production.yaml -f manual/compose.bootstrap.yaml config --quiet
docker compose --env-file manual/.env.production -f manual/compose.production.yaml -f manual/compose.bootstrap.yaml up -d --wait gateway redis
```

From the administrator's computer, open the SSH tunnel and visit the setup
wizard over localhost:

```sh
ssh -L 3000:127.0.0.1:3000 <ssh-user>@<public-ip>
```

Open `http://localhost:3000/setup`. Create the root account, finish system
initialization, sign in, and enroll MFA/passkeys. Then stop the bootstrap stack
and allow public HTTPS traffic in both the OCI security list and VM firewall;
keep SSH port 22 restricted to the administrator's current IP:

```sh
docker compose --env-file manual/.env.production -f manual/compose.production.yaml down
```

Start production without the bootstrap overlay:

```sh
docker compose --env-file manual/.env.production -f manual/compose.production.yaml config --quiet
docker compose --env-file manual/.env.production -f manual/compose.production.yaml up -d --wait
```

The public IPv4 is the API host, so no DNS record is required for the initial
pilot. Confirm HTTPS and set New API's server address to `https://<public-ip>`.

The build uses **Fakkah AI** as its default name and starts with public
registration disabled. Keep New API's required attribution visible. Add the
seven Sidrune channels in the admin dashboard, preview and apply their model
catalog, and verify the published resale rates and group match the approved
terms. Save customer payment instructions and a support contact; the top-up
API rejects new orders until both are present. Create one test customer, verify
key rotation and usage, and keep registration closed until payment, support,
catalog, and backup/restore acceptance are complete. Only then enable public
sign-ups if you are ready to accept them. Do not switch this database out of
manual mode.

The free Neon plan has usage quotas and scales compute to zero after five idle
minutes. The permanent database branch avoids the seven-day staging expiry,
but free compute/storage and an idle-reclaimable free VM do not provide a
production uptime guarantee. Keep the initial service invite-only and monitor
Neon usage. Do not make a live generation call during local acceptance; an
account owner must approve any billable provider request separately.

## Production Neon backups to OCI Object Storage

The two scripts in this directory back up only the permanent production Neon
database; they do not back up New API's local logs or Redis cache. Dumps and
their SHA-256 sidecars go into a private OCI bucket under
**fakkah/neon-production/**. The restore script verifies the checksum and will
only restore into a different, direct Neon endpoint whose database is empty.
It uses one PostgreSQL transaction, so a failed restore leaves that target
unchanged. Use a new empty Neon branch based on the empty baseline branch, not
a sibling of production that already contains customer data.

Create a private Object Storage bucket such as **fakkah-backups** in the same OCI
region as the VM. Create an OCI dynamic group whose matching rule names the
VM's exact instance OCID. Give that group access only to this bucket and the
backup prefix; the host needs to upload and read backups, but it does not need
permission to delete objects. One policy is:

    Allow dynamic-group fakkah-backup-vm to manage objects in compartment <bucket-compartment>
    where all {
      target.bucket.name = 'fakkah-backups',
      target.object.name = 'fakkah/neon-production/*',
      any {
        request.permission = 'OBJECT_INSPECT',
        request.permission = 'OBJECT_READ',
        request.permission = 'OBJECT_CREATE',
        request.permission = 'OBJECT_OVERWRITE'
      }
    }

The scripts use OCI instance-principal authentication, so no OCI API signing
key is saved on the VM. Install the official OCI CLI so its executable is at
**/usr/local/bin/oci**, and pull the pinned PostgreSQL client image on the VM. Then
install the systemd units:

    sudo install -d -m 0750 /opt/fakkah/manual /etc/fakkah
    # Run from the New API checkout root on the VM.
    sudo docker pull postgres:18.2-alpine@sha256:035b9ab53cfa147d7202b61f5f7782b939ae815b7d6bc81c96b7b42ff1fca950
    sudo chmod 0750 manual/backup-neon.sh manual/restore-neon.sh
    sudo install -m 0644 manual/fakkah-db-backup.service manual/fakkah-db-backup.timer /etc/systemd/system/
    sudo install -o root -g root -m 0600 manual/backup.env.example /etc/fakkah/backup.env
    sudoedit /etc/fakkah/backup.env
    sudo systemctl daemon-reload
    sudo systemctl enable --now fakkah-db-backup.timer
    sudo systemctl start fakkah-db-backup.service
    sudo systemctl status fakkah-db-backup.service --no-pager

Fill in the VM's OCI region, tenancy Object Storage namespace, and bucket name.
The service reads the production Neon URL from the root-only
**/opt/fakkah/manual/.env.production**. Run a first backup manually and verify
that both the **.dump** and **.dump.sha256** objects exist. The timer runs every
day at 03:10 UTC, including after a stopped VM starts again.

**backup-lifecycle.json** is a disabled example. It is deliberately not
applied automatically because enabling its 30-day expiration permanently
deletes older backups. Choose and approve a retention period after checking the
bucket's storage allowance; then apply an enabled policy through the OCI
Console. Until then, monitor free storage and remove no backup automatically.

Before launch, restore a backup into a newly created empty Neon endpoint and
verify the accounts, wallet ledger, channels, managed key, and usage history.
Never aim a restore at production. This rehearsal verifies the database only;
keep the matching deployment secrets and any separately retained logs secure.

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

- `FAKKAH_MANUAL_MODE=true` is set by the harness only. Use a fresh, dedicated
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

