#!/usr/bin/env bash
# Custom-format dump shared by the manual backup and the restore rehearsal.
# Callers set POSTGRES_URL or DATABASE_URL, and DUMP_PATH.
# Ownership and privileges are omitted so a restore does not depend on source roles.

set -euo pipefail

if [ -z "${DUMP_PATH:-}" ]; then
  echo "DUMP_PATH is required" >&2
  exit 1
fi

url="${POSTGRES_URL:-${DATABASE_URL:-}}"
if [ -z "$url" ]; then
  echo "POSTGRES_URL or DATABASE_URL is required" >&2
  exit 1
fi

pg_dump --format=custom --no-owner --no-acl --file="$DUMP_PATH" --dbname="$url"
