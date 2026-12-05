#!/usr/bin/env bash
# Manual encrypted backup.
# Dump with scripts/db-backup/dump.sh, encrypt with age, delete the plaintext,
# then upload the ciphertext to private S3-compatible object storage.
# The decryption key is never read here. See scripts/db-backup/DESIGN.md.

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

fail() {
  echo "backup failed: $1" >&2
  exit 1
}

require_set() {
  local name="$1"
  local value="$2"
  if [ -z "$value" ]; then
    fail "${name} is required"
  fi
}

url="${POSTGRES_URL:-}"
if [ -z "$url" ]; then
  url="${DATABASE_URL:-}"
fi
require_set "POSTGRES_URL or DATABASE_URL" "$url"

recipient="${BACKUP_AGE_RECIPIENT:-}"
require_set "BACKUP_AGE_RECIPIENT" "$recipient"
case "$recipient" in
  *[[:space:]]*) fail "BACKUP_AGE_RECIPIENT must be a single age public recipient" ;;
  age1*) ;;
  *) fail "BACKUP_AGE_RECIPIENT must be an age public recipient" ;;
esac

endpoint="${BACKUP_S3_ENDPOINT:-}"
bucket="${BACKUP_S3_BUCKET:-}"
access_key="${BACKUP_S3_ACCESS_KEY_ID:-}"
secret_key="${BACKUP_S3_SECRET_ACCESS_KEY:-}"
require_set "BACKUP_S3_ENDPOINT" "$endpoint"
require_set "BACKUP_S3_BUCKET" "$bucket"
require_set "BACKUP_S3_ACCESS_KEY_ID" "$access_key"
require_set "BACKUP_S3_SECRET_ACCESS_KEY" "$secret_key"

command -v pg_dump >/dev/null 2>&1 || fail "pg_dump is not installed"
command -v age >/dev/null 2>&1 || fail "age is not installed"
command -v aws >/dev/null 2>&1 || fail "S3-compatible upload client is not installed"

region="${BACKUP_S3_REGION:-us-east-1}"
prefix="${BACKUP_S3_PREFIX:-}"
prefix="${prefix#/}"
if [ -n "$prefix" ]; then
  case "$prefix" in
    */) ;;
    *) prefix="${prefix}/" ;;
  esac
fi

# Timestamped object name. Retention is an owner bucket setting.
# This script does not call a lifecycle API and does not delete older objects.
stamp=$(date -u +%Y%m%dT%H%M%SZ)
object_key="${prefix}postgres-${stamp}.dump.age"
retention_note="Timestamped objects. This workflow does not expire or delete them. Set bucket retention separately."

workdir=$(mktemp -d)
chmod 700 "$workdir"
cleanup() {
  rm -rf "$workdir"
}
trap cleanup EXIT

dump_path="${workdir}/dump.custom"
encrypted_path="${workdir}/dump.custom.age"

POSTGRES_URL="$url" DUMP_PATH="$dump_path" bash "${ROOT}/scripts/db-backup/dump.sh"

age --recipient "$recipient" --output "$encrypted_path" "$dump_path"
rm -f "$dump_path"
if [ -e "$dump_path" ]; then
  fail "plaintext dump was not removed"
fi

header=$(head -n 1 "$encrypted_path")
if [ "$header" != "age-encryption.org/v1" ]; then
  fail "encrypted output is not an age file"
fi

config_path="${workdir}/aws-config"
cat >"$config_path" <<EOF
[default]
s3 =
    addressing_style = path
EOF
chmod 600 "$config_path"

export AWS_ACCESS_KEY_ID="$access_key"
export AWS_SECRET_ACCESS_KEY="$secret_key"
export AWS_DEFAULT_REGION="$region"
export AWS_EC2_METADATA_DISABLED=true
export AWS_CONFIG_FILE="$config_path"
unset AWS_SESSION_TOKEN || true

aws s3 cp "$encrypted_path" "s3://${bucket}/${object_key}" \
  --endpoint-url "$endpoint" \
  --only-show-errors \
  --metadata "retention-note=${retention_note}"

local_size=$(stat -c '%s' "$encrypted_path")
remote_size=$(
  aws s3api head-object \
    --bucket "$bucket" \
    --key "$object_key" \
    --endpoint-url "$endpoint" \
    --query ContentLength \
    --output text 2>/dev/null
) || fail "backup object size check failed"
case "$local_size" in
  '' | *[!0-9]*) fail "backup object size check failed" ;;
esac
case "$remote_size" in
  '' | *[!0-9]*) fail "backup object size check failed" ;;
esac
if [ "$local_size" -le 0 ] || [ "$remote_size" -ne "$local_size" ]; then
  fail "backup object size does not match the ciphertext"
fi

object_base=${endpoint%/}
object_url="${object_base}/${bucket}/${object_key}"
http_code=$(
  curl --silent --output /dev/null --write-out '%{http_code}' --max-time 30 -- "$object_url" || true
)
case "$http_code" in
  200)
    fail "backup object is readable without credentials"
    ;;
  [0-9][0-9][0-9])
    if [ "$http_code" = "000" ]; then
      fail "backup object privacy check failed"
    fi
    ;;
  *)
    fail "backup object privacy check failed"
    ;;
esac

echo "uploaded encrypted backup"
