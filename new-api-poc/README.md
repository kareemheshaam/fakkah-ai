# Fakkah AI / New API — local PoC

**Loopback, synthetic traffic only. Do not deploy as-is.** See the [architecture decision](ADR.md), [verification, billing and security report](REPORT.md), and [CC Switch checklist](CC-SWITCH.md). This page describes the stock routing demo; it involves no source fork, gateway rewrite, live provider call, payment, or Phase 1 credential. For the separate opt-in extension see [manual wallet and single customer key](manual/README.md).

```text
Customer key + fakkah-demo-model  →  Fakkah New API (127.0.0.1:3100)
                                       ├─ New API Type 60 → Local New API A / model-a → Type 1 → fixture A
                                       └─ New API Type 60 → Local New API B / model-b → Type 1 → fixture B
```

The provider replicas are real instances of the same pinned release, not substitutes for the Type 60 protocol. The two leaf fixtures implement `GET /v1/models` and `POST /v1/chat/completions`, bearer validation, JSON and SSE usage, and a control-key-only 503 toggle. They keep bounded, in-memory request observations (route, model match, stream flag, status, and authorization match; no raw keys, headers or prompts). They never contact an upstream. `verify.mjs` provisions through the same HTTP management API used by the dashboard; it never edits the database. The management UI is unchanged.

## Docker (preferred for a repeatable PostgreSQL + Redis test)

Based on the [tagged Compose file](https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/docker-compose.yml) and the [official deployment guide](https://docs.newapi.ai/en/docs/installation/deployment-methods/docker-compose-installation). Version tags and registry manifest SHA-256 digests are pinned. Fakkah uses PostgreSQL and Redis; the provider replicas use separate SQLite volumes. Gateway, upstreams, mocks, database, cache and runner have no published ports and use an `internal` bridge. A dedicated TCP forwarder joins that bridge and an ingress bridge so Docker can publish just the gateway on `127.0.0.1`; it has a fixed destination and doesn't handle HTTP or inspect payloads. Set `POC_PORT` if 3100 is in use. Run commands from `D:\fakkah_ai\new-api-poc`:

```powershell
node local.mjs init                       # first time only; creates ignored .env and .local

docker info                               # must show a running Linux Server

docker compose --profile tools config --quiet  # validates; do not print rendered secrets

docker compose pull                      # public images only; no provider traffic

docker compose up -d --wait

docker compose run --rm runner           # fresh dedicated volumes only; nonzero on failed assertions

docker compose ps

docker compose logs --tail 100 gateway upstream-a upstream-b

docker compose stop                      # stop without discarding state

docker compose up -d --wait               # restart existing state; no re-seed
```

Use `.local/credentials.json` locally for the gateway root login, normal customer login and customer relay key after provisioning. Do not open a setup wizard while the runner is seeding; it creates a random root and disables open registration. `.env` documents its inputs in [`.env.example`](.env.example); generation never overwrites an existing `.env`. Protect these files and database backups with user-only file permissions/ACLs (Unix `0600` does not configure a Windows ACL). The positive routing tests leave B enabled and preferred. Inspect the admin UI at `http://127.0.0.1:3100`; on **Channels**, the two `poc-upstream-*` rows show the shared alias, mappings, group and priority. A has priority 20, B ends at 30; both have weight 1. The native channel wizard calls its Type 60 option **New API**. Use the upstream origin with no trailing `/v1`, the upstream *relay token* (not its admin password), a public alias under Models, and a JSON map from that alias to the exact upstream name. Keep automatic disabling off when reproducing the retry test. Global retries `1` and retry status `503` are fixture settings, not production defaults.

**Reset only this disposable Compose project:** back it up first if its logs/accounts matter, then run `docker compose --profile tools down --volumes`, `docker compose up -d --wait`, and `docker compose run --rm runner`. The first command erases **this PoC's named volumes**; it was not run here. The runner refuses initialized instances and does not re-seed existing data. Local reports and credentials on disk are replaced by a fresh successful seed; archive them separately if needed. Keep `.env` for routine start/stop; if intentionally rotating all secrets, do so only after shutting down and removing the fresh PoC data that depends on them.

**Observed on December 16, 2026:** [Stock results](evidence/compose-stock.json) verify the PostgreSQL 17.10 / Redis 7.4.9 topology. The stock image still returns mapped model IDs and internal channel IDs in the sampled responses, so the runner exits 1 for those two assertions. The [separate production-image test](evidence/compose-patched.json) passed the sample channel-ID privacy and payment tests; it does not make mapped names private.

### Backup / restore rehearsal (verified with synthetic accounts)

1. Stop gateway and replicas (`docker compose stop gateway upstream-a upstream-b`), leaving PostgreSQL running. Create a new, privately ACL'd backup directory inside `.local`. Save a binary PostgreSQL dump inside the container, then copy it out to avoid PowerShell binary redirection:

   ```powershell
   New-Item -ItemType Directory .local/backup
   docker compose exec -T postgres pg_dump -U fakkah -d fakkah -Fc -f /tmp/fakkah.dump
   docker compose cp postgres:/tmp/fakkah.dump .local/backup/fakkah.dump
   docker compose exec -T postgres rm /tmp/fakkah.dump
   docker compose cp gateway:/data .local/backup/gateway-data
   docker compose cp upstream-a:/data .local/backup/upstream-a-data
   docker compose cp upstream-b:/data .local/backup/upstream-b-data
   ```

   Store the matching `.env` in a separate secret store; losing the crypto/session secrets or fixture keys may break restored state. The PostgreSQL dump contains accounts, keys, config, balances and usage. The replica snapshots are quiescent and include all SQLite sidecars, if present. Treat all snapshots as secrets. Redis here is for cache/rate counters; start fresh Redis on restore, not stale cached credentials/quota. If adding durable queue features later, revisit whether Redis must also be backed up.
2. Restore into an empty **separate** Compose project before considering replacement. Stop the original or set `$env:POC_PORT` to another unused loopback port for the restore. Use the matching secret file and `-p fakkah-new-api-restore` on every command below. Do not run the seed runner on a restore.

   ```powershell
   docker compose -p fakkah-new-api-restore up -d --wait postgres redis
   docker compose -p fakkah-new-api-restore cp .local/backup/fakkah.dump postgres:/tmp/fakkah.dump
   docker compose -p fakkah-new-api-restore exec -T postgres pg_restore -U fakkah -d fakkah --single-transaction --exit-on-error /tmp/fakkah.dump
   docker compose -p fakkah-new-api-restore exec -T postgres rm /tmp/fakkah.dump
   docker compose -p fakkah-new-api-restore create gateway upstream-a upstream-b
   docker compose -p fakkah-new-api-restore cp .local/backup/gateway-data/. gateway:/data/
   docker compose -p fakkah-new-api-restore cp .local/backup/upstream-a-data/. upstream-a:/data/
   docker compose -p fakkah-new-api-restore cp .local/backup/upstream-b-data/. upstream-b:/data/
   docker compose -p fakkah-new-api-restore up -d --wait
   ```

   Verify root and customer access, alias routing, quota and usage from the backup, then stop the restore project. The December 16 rehearsal compared the restored balance, usage history and channel priorities with the original, authenticated with the same key, and routed a new metered request to B after starting with fresh Redis. See [restore evidence](evidence/compose-restore.json). Store production backups off host, encrypt them, and rehearse restore against RPO/RTO targets.

## Windows fallback (verified here)

The initial December 13 attempt was blocked by `HCS_E_HYPERV_NOT_INSTALLED`; the Linux engine was running and Compose was exercised successfully on December 16. If the error recurs, check hardware virtualization in UEFI/BIOS (or nested virtualization in a VM), Windows Virtual Machine Platform/WSL2, and Docker Desktop's Linux engine. `docker info` should report a Server before running Compose.

From the [official release](https://github.com/QuantumNous/new-api/releases/tag/v1.0.0-rc.52), obtain `new-api-v1.0.0-rc.52.exe`. The runner verifies its Windows x64 SHA-256 against the release checksum before execution. From `new-api-poc`:

```powershell
node local.mjs native 'C:\absolute\path\to\new-api-v1.0.0-rc.52.exe'
# Or keep it running for a manual client check until Ctrl+C:
node local.mjs native 'C:\absolute\path\to\new-api-v1.0.0-rc.52.exe' --hold
```

Requires Node 24+ and unused loopback ports 3100–3102 and 3201–3202. The runner uses three fresh SQLite databases, in-memory channel caches, random per-process secrets, and two in-process mock servers. It does not read the Compose `.env` or Phase 1 settings. It creates an ignored `.local/native-*` run directory with `credentials.json`, `results.json`, SQLite state and process/application logs. The native run is disposable; restarting creates a new directory and credentials. An exit status of 1 is currently expected because two explicit privacy assertions fail; do not treat this as a green production gate. If the installed Phase 1 `openai` SDK dependency is available, the native runner also exercises it against this gateway.

## Customer smoke example

Use **only** `customerKey` from the current run, never gateway admin or provider credentials. In a private PowerShell session assign that key to `$env:FAKKAH_POC_KEY` and run (do not paste the key into terminal history or share it):

```powershell
$auth = @{ Authorization = "Bearer $env:FAKKAH_POC_KEY" }
Invoke-RestMethod 'http://127.0.0.1:3100/v1/models' -Headers $auth
$body = @{ model = 'fakkah-demo-model'; messages = @(@{ role = 'user'; content = 'Demo fixture only.' }) } | ConvertTo-Json -Depth 4
Invoke-RestMethod 'http://127.0.0.1:3100/v1/chat/completions' -Headers $auth -ContentType 'application/json' -Method Post -Body $body
Remove-Item Env:FAKKAH_POC_KEY
```

The customer model to **send** is always `fakkah-demo-model`. The PoC intentionally leaves failed upstream-model response visibility and internal channel-ID assertions visible; do not present those values as public model IDs or as production behavior to accept.
