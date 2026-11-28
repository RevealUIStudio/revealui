#!/usr/bin/env bash
# Install the PostgreSQL 16 client.
# Prefer the distro package postgresql-client-16. When that package is absent,
# install it from the PostgreSQL apt repository after the signing key fingerprint matches.

set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

# PostgreSQL apt repository signing key (ACCC4CF8), full fingerprint, no spaces.
PGDG_FINGERPRINT=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8

if [ "$(id -u)" -eq 0 ]; then
  as_root() { "$@"; }
else
  as_root() { sudo "$@"; }
fi

as_root apt-get update

if apt-cache show postgresql-client-16 >/dev/null 2>&1; then
  as_root apt-get install -y postgresql-client-16
else
  # shellcheck disable=SC1091
  . /etc/os-release
  if [ -z "${VERSION_CODENAME:-}" ]; then
    echo "VERSION_CODENAME is required to select the PostgreSQL apt suite" >&2
    exit 1
  fi

  as_root apt-get install -y ca-certificates curl gnupg
  as_root install -d /usr/share/keyrings

  key_asc=$(mktemp)
  key_gpg=$(mktemp)
  curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
    --output "$key_asc" \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc
  fingerprint=$(gpg --show-keys --with-colons "$key_asc" | awk -F: '$1 == "fpr" { print $10; exit }')
  if [ "$fingerprint" != "$PGDG_FINGERPRINT" ]; then
    echo "PostgreSQL apt key fingerprint mismatch" >&2
    rm -f "$key_asc" "$key_gpg"
    exit 1
  fi
  gpg --dearmor <"$key_asc" >"$key_gpg"
  rm -f "$key_asc"
  as_root mv "$key_gpg" /usr/share/keyrings/postgresql.gpg
  as_root chmod 644 /usr/share/keyrings/postgresql.gpg

  echo "deb [signed-by=/usr/share/keyrings/postgresql.gpg] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" |
    as_root tee /etc/apt/sources.list.d/pgdg.list >/dev/null
  as_root apt-get update
  as_root apt-get install -y postgresql-client-16
fi

if [ ! -x /usr/lib/postgresql/16/bin/pg_dump ] || [ ! -x /usr/lib/postgresql/16/bin/pg_restore ]; then
  echo "PostgreSQL 16 client binaries are missing" >&2
  exit 1
fi
