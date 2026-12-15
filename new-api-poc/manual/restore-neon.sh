#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

: "${OCI_REGION:?Set OCI_REGION in the backup environment file.}"
: "${OCI_NAMESPACE:?Set OCI_NAMESPACE in the backup environment file.}"
: "${OCI_BACKUP_BUCKET:?Set OCI_BACKUP_BUCKET in the backup environment file.}"
: "${RESTORE_OBJECT:?Set RESTORE_OBJECT to an existing backup object name.}"
: "${RESTORE_DATABASE_URL_UNPOOLED:?Set this to a new, empty Neon branch.}"
OCI_CLI="${OCI_CLI:-oci}"

for command_name in docker "$OCI_CLI" mktemp python3 sha256sum awk; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf 'Required command is unavailable: %s\n' "$command_name" >&2
    exit 1
  fi
done

ENV_FILE="${FAKKAH_ENV_FILE:-/opt/fakkah/manual/.env.production}"
POSTGRES_CLIENT_IMAGE="${POSTGRES_CLIENT_IMAGE:-postgres:18.2-alpine@sha256:035b9ab53cfa147d7202b61f5f7782b939ae815b7d6bc81c96b7b42ff1fca950}"
DOCKER_NETWORK_ARGS=()
if [[ -n "${POSTGRES_CLIENT_NETWORK:-}" ]]; then
  DOCKER_NETWORK_ARGS=(--network "$POSTGRES_CLIENT_NETWORK")
fi
if [[ ! -r "$ENV_FILE" ]]; then
  printf 'Cannot read the Fakkah production environment file.\n' >&2
  exit 1
fi

db_line="$(grep -m 1 '^DATABASE_URL_UNPOOLED=' "$ENV_FILE" || true)"
if [[ -z "$db_line" ]]; then
  printf 'DATABASE_URL_UNPOOLED is missing from the Fakkah environment file.\n' >&2
  exit 1
fi
production_url="${db_line#*=}"
production_url="${production_url%$'\r'}"
production_url="${production_url#\"}"
production_url="${production_url%\"}"
production_url="${production_url#\'}"
production_url="${production_url%\'}"

restore_host="$(FAKKAH_PRODUCTION_URL="$production_url" python3 - <<'PY'
import os
import re
import sys
from urllib.parse import parse_qsl, urlsplit


def direct_neon_host(uri):
    url = urlsplit(uri)
    host = url.hostname or ""
    if (
        url.scheme not in {"postgres", "postgresql"}
        or not re.fullmatch(r"ep-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech", host)
        or host.partition(".")[0].endswith("-pooler")
        or url.port not in {5432, None}
        or not url.username
        or len(url.path) < 2
        or url.fragment
    ):
        raise ValueError
    # Reject connection options that can override the URL authority.
    options = parse_qsl(url.query, strict_parsing=True)
    if any(name not in {"sslmode", "channel_binding", "connect_timeout", "application_name"}
           for name, _ in options):
        raise ValueError
    return host


try:
    source = direct_neon_host(os.environ["FAKKAH_PRODUCTION_URL"])
    target = direct_neon_host(os.environ["RESTORE_DATABASE_URL_UNPOOLED"])
except ValueError:
    sys.exit("Supply direct Neon URLs for the production and restore branches.")

if target.partition(".")[0] == source.partition(".")[0]:
    sys.exit("Restore target must use a different Neon endpoint from production.")
print(target)
PY
)"

workdir="$(mktemp -d "${TMPDIR:-/tmp}/fakkah-neon-restore.XXXXXXXX")"
trap 'rm -rf -- "$workdir"' EXIT
trap 'exit 1' HUP INT TERM
dump_file="$workdir/neon-production.dump"
checksum_file="$workdir/neon-production.dump.sha256"

"$OCI_CLI" --auth instance_principal --region "$OCI_REGION" os object get \
  --namespace-name "$OCI_NAMESPACE" \
  --bucket-name "$OCI_BACKUP_BUCKET" \
  --name "$RESTORE_OBJECT" \
  --file "$dump_file" >/dev/null

"$OCI_CLI" --auth instance_principal --region "$OCI_REGION" os object get \
  --namespace-name "$OCI_NAMESPACE" \
  --bucket-name "$OCI_BACKUP_BUCKET" \
  --name "$RESTORE_OBJECT.sha256" \
  --file "$checksum_file" >/dev/null

if [[ ! -s "$dump_file" ]]; then
  printf 'The selected backup object is empty or unavailable.\n' >&2
  exit 1
fi

expected_hash="$(cat "$checksum_file")"
if [[ ! "$expected_hash" =~ ^[[:xdigit:]]{64}$ ]] ||
   [[ "$(sha256sum "$dump_file" | awk '{print $1}')" != "$expected_hash" ]]; then
  printf 'Database backup SHA-256 validation failed.\n' >&2
  exit 1
fi

empty_target_query="$(cat <<'SQL'
SELECT NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_namespace
  WHERE nspname NOT IN ('public', 'information_schema') AND left(nspname, 3) <> 'pg_'
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_depend
  WHERE refclassid = 'pg_catalog.pg_namespace'::regclass
    AND refobjid = 'public'::regnamespace
);
SQL
)"

DATABASE_URL="$RESTORE_DATABASE_URL_UNPOOLED" PGCONNECT_TIMEOUT=15 docker run --rm -i "${DOCKER_NETWORK_ARGS[@]}" \
  --env DATABASE_URL --env PGCONNECT_TIMEOUT \
  "$POSTGRES_CLIENT_IMAGE" sh -ec '
    if [ "$(psql -XqAt -v ON_ERROR_STOP=1 "$DATABASE_URL" -c "$1")" != t ]; then
      printf "Restore target is not an empty database or could not be checked.\n" >&2
      exit 1
    fi
    exec pg_restore --format=custom --single-transaction --no-owner --no-acl \
      --dbname "$DATABASE_URL"
  ' restore "$empty_target_query" < "$dump_file"

printf 'Restored %s into the separate Neon branch host %s.\n' \
  "$RESTORE_OBJECT" "$restore_host"
