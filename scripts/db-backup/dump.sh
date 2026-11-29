#!/usr/bin/env bash
# Custom-format dump shared by the manual backup and the restore rehearsal.
# Callers set POSTGRES_URL or DATABASE_URL, and DUMP_PATH.
# Ownership and privileges are omitted so a restore does not depend on source roles.
# The client and the server must both be PostgreSQL major 18. The connection
# string is never printed.

set -euo pipefail

PG18_BIN=/usr/lib/postgresql/18/bin
PG_DUMP="${PG18_BIN}/pg_dump"
PG_PSQL="${PG18_BIN}/psql"

tool_major() {
  local line token major
  line=$("$1" --version)
  major=""
  for token in $line; do
    case "$token" in
      [0-9]*)
        major="${token%%.*}"
        break
        ;;
    esac
  done
  printf '%s' "$major"
}

if [ -z "${DUMP_PATH:-}" ]; then
  echo "DUMP_PATH is required" >&2
  exit 1
fi

url="${POSTGRES_URL:-${DATABASE_URL:-}}"
if [ -z "$url" ]; then
  echo "POSTGRES_URL or DATABASE_URL is required" >&2
  exit 1
fi

if [ ! -x "$PG_DUMP" ] || [ ! -x "$PG_PSQL" ]; then
  echo "PostgreSQL 18 client is not installed" >&2
  exit 1
fi

dump_major=$(tool_major "$PG_DUMP")
if [ "$dump_major" != "18" ]; then
  echo "pg_dump major version is ${dump_major:-unknown}, expected 18" >&2
  exit 1
fi

server_num=$("$PG_PSQL" "$url" -v ON_ERROR_STOP=1 -Atqc "SHOW server_version_num" 2>/dev/null) || {
  echo "database server version check failed" >&2
  exit 1
}
case "$server_num" in
  '' | *[!0-9]*)
    echo "database server version check failed" >&2
    exit 1
    ;;
esac
server_major=$((server_num / 10000))
if [ "$server_major" != "18" ]; then
  echo "database server major version is ${server_major}, expected 18" >&2
  exit 1
fi

"$PG_DUMP" --format=custom --no-owner --no-acl --file="$DUMP_PATH" --dbname="$url"
