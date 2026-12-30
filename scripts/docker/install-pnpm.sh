#!/bin/sh
# Installs the pinned pnpm standalone binary in a container image without npm
# or corepack (Node 26 images ship no corepack). The version must match
# packageManager in package.json; scripts/validate/__tests__/install-pnpm.test.ts
# checks that. Each tarball is checked against the sha512 of the registry
# integrity before it is unpacked.
set -eu

PNPM_VERSION=12.30.1

if ls /lib/ld-musl-* >/dev/null 2>&1; then libc=-musl; else libc=; fi
case "$(uname -m)" in
  x86_64) cpu=x64 ;;
  aarch64 | arm64) cpu=arm64 ;;
  *) echo "install-pnpm: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
target="linux-$cpu$libc"
case "$target" in
  linux-x64-musl) sum=2ec72e3072b66d72c1743645466b8dcfaa0dc455ed6dd0b1459e00e6bd201248408516b6f3d1f469d75059c592e7942b440fec719e2c6bf88515fc6a2e68f08f ;;
  linux-arm64-musl) sum=7a45e82d82bd400f12363b6319b3bcf2a3f9a3c7e864e54833f12f81a659d94c04280f375b0f475a527808fedf42026787becaa170fa4fecfbc444a5ce6bdb69 ;;
  linux-x64) sum=58c3f0230b0a7b1eddd721dc26df9c6da0d5ddc82a1b6ea455fdfed03e2593451b8dd3f08b63a94e1da58fb5da782f722ef718e329b0c0368ae8ff932eb3f969 ;;
  linux-arm64) sum=dd28802b2e83e3e16cee3cb7c4d21d2f56edd4083d0c3f0ae45181844579a2e3195c9f1705c04476a66b772a70a14debe7c9bf9ddf6acbda5191a3309daa5e46 ;;
esac

url="https://registry.npmjs.org/@pnpm/exe.$target/-/exe.$target-$PNPM_VERSION.tgz"
tmp="$(mktemp -d)"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL -o "$tmp/pnpm.tgz" "$url"
else
  wget -q -O "$tmp/pnpm.tgz" "$url"
fi
echo "$sum  $tmp/pnpm.tgz" | sha512sum -c -
mkdir -p /usr/local/lib/pnpm
tar -xzf "$tmp/pnpm.tgz" -C /usr/local/lib/pnpm --strip-components=1
ln -sf /usr/local/lib/pnpm/pnpm /usr/local/bin/pnpm
rm -rf "$tmp"
[ "$(pnpm --version)" = "$PNPM_VERSION" ]
