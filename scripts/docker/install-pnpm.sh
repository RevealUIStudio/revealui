#!/bin/sh
# Installs the pinned pnpm standalone binary in a container image without npm
# or corepack (Node 26 images ship no corepack). The version must match
# packageManager in package.json; scripts/validate/__tests__/install-pnpm.test.ts
# checks that. Each tarball is checked against the sha512 of the registry
# integrity before it is unpacked.
set -eu

PNPM_VERSION=12.29.0

if ls /lib/ld-musl-* >/dev/null 2>&1; then libc=-musl; else libc=; fi
case "$(uname -m)" in
  x86_64) cpu=x64 ;;
  aarch64 | arm64) cpu=arm64 ;;
  *) echo "install-pnpm: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac
target="linux-$cpu$libc"
case "$target" in
  linux-x64-musl) sum=cd4040c7d408b60957b91d5db3a05808d8bf2be8d8cc8b217ce51971af30adb6ab56ff65e9db1c93b6034d5e4bbbf239b251b9f8df37c28eedc628fd6b3cdd9d ;;
  linux-arm64-musl) sum=40bc5341d22fe3c621103569aa38d63ced431ce6a5a3498729feb8cb1c05a48b5fd0cd68252f7e0dd1a3d8e281ea0eb964807d440b08995e2b3a5eba666fd5a9 ;;
  linux-x64) sum=983aee2829ac194aa37dd3e7f14b84f1ffc0cb33a73388ce39c57e6e23255304d9d899e6649db3d099f46acccdc5a322051ee7a7ca8abd4abe869fb31d86d341 ;;
  linux-arm64) sum=b5e8e75edc23c064c8fef990539a17e62c642f4116b4b8741dd8b6a3e50b68c371307317e2762657a597388e1bb58c47a42d5bcf7bf1f57855978bab0e0e48de ;;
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
