#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

: "${OCI_REGION:?Set OCI_REGION in the backup environment file.}"
: "${OCI_NAMESPACE:?Set OCI_NAMESPACE in the backup environment file.}"
: "${OCI_BACKUP_BUCKET:?Set OCI_BACKUP_BUCKET in the backup environment file.}"
OCI_CLI="${OCI_CLI:-oci}"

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
DATABASE_URL_UNPOOLED="${db_line#*=}"
DATABASE_URL_UNPOOLED="${DATABASE_URL_UNPOOLED%$'\r'}"
DATABASE_URL_UNPOOLED="${DATABASE_URL_UNPOOLED#\"}"
DATABASE_URL_UNPOOLED="${DATABASE_URL_UNPOOLED%\"}"
DATABASE_URL_UNPOOLED="${DATABASE_URL_UNPOOLED#\'}"
DATABASE_URL_UNPOOLED="${DATABASE_URL_UNPOOLED%\'}"
if [[ ! "$DATABASE_URL_UNPOOLED" =~ ^postgres(ql)?:// ]]; then
  printf 'DATABASE_URL_UNPOOLED is not a PostgreSQL connection URL.\n' >&2
  exit 1
fi

for command_name in docker "$OCI_CLI" mktemp sha256sum awk wc; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf 'Required command is unavailable: %s\n' "$command_name" >&2
    exit 1
  fi
done

workdir="$(mktemp -d "${TMPDIR:-/tmp}/fakkah-neon-backup.XXXXXXXX")"
trap 'rm -rf -- "$workdir"' EXIT
trap 'exit 1' HUP INT TERM
dump_file="$workdir/neon-production.dump"
checksum_file="$workdir/neon-production.dump.sha256"
object_name="fakkah/neon-production/db-$(date -u +%Y%m%dT%H%M%SZ)-${workdir##*.}.dump"

DATABASE_URL="$DATABASE_URL_UNPOOLED" PGCONNECT_TIMEOUT=15 docker run --rm "${DOCKER_NETWORK_ARGS[@]}" \
  --env DATABASE_URL --env PGCONNECT_TIMEOUT \
  "$POSTGRES_CLIENT_IMAGE" sh -ec \
  'exec pg_dump --format=custom --no-owner --no-acl "$DATABASE_URL"' \
  > "$dump_file"

if [[ ! -s "$dump_file" ]]; then
  printf 'Database backup produced an empty dump.\n' >&2
  exit 1
fi

sha256sum "$dump_file" | awk '{print $1}' > "$checksum_file"

"$OCI_CLI" --auth instance_principal --region "$OCI_REGION" os object put \
  --namespace-name "$OCI_NAMESPACE" \
  --bucket-name "$OCI_BACKUP_BUCKET" \
  --name "$object_name" \
  --file "$dump_file" \
  --content-type application/octet-stream \
  --verify-checksum \
  --no-overwrite >/dev/null

"$OCI_CLI" --auth instance_principal --region "$OCI_REGION" os object put \
  --namespace-name "$OCI_NAMESPACE" \
  --bucket-name "$OCI_BACKUP_BUCKET" \
  --name "$object_name.sha256" \
  --file "$checksum_file" \
  --content-type text/plain \
  --verify-checksum \
  --no-overwrite >/dev/null

printf 'Uploaded database backup: %s (%s bytes, SHA-256 %s)\n' \
  "$object_name" "$(wc -c < "$dump_file" | tr -d ' ')" "$(cat "$checksum_file")"
