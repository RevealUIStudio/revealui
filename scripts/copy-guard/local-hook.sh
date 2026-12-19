#!/usr/bin/env bash
# Optional local hook for copy-guard. CI is the authority; this only gives an earlier, friendlier failure.
# Usage: local-hook.sh pre-commit | local-hook.sh commit-msg MSGFILE
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(git rev-parse --show-toplevel)"
G="$HERE/copy_guard.py"
mode="${1:-pre-commit}"
checks="dash,price"
[ -f "$ROOT/.vendor-name-watchlist.local" ] || [ -n "${VENDOR_NAME_PATTERNS:-}" ] && checks="$checks,vendor"
[ -f "$ROOT/.client-name-watchlist.local" ] || [ -n "${CLIENT_LEAK_PATTERNS:-}" ] && checks="$checks,client"
case "$mode" in
  pre-commit)
    mapfile -d '' files < <(git diff --cached --name-only -z --diff-filter=ACMR)
    [ "${#files[@]}" -eq 0 ] && exit 0
    python3 "$G" --repo "$ROOT" --checks "$checks" --diff-base HEAD --added-lines-only --quiet-ok || {
      echo "copy-guard: fix the lines above, or run: python3 scripts/copy-guard/copy_guard.py --help" >&2; exit 1; }
    ;;
  commit-msg)
    msg="$(cat "${2:?commit message file}")"
    msg_checks=$(echo "$checks" | tr "," "\n" | grep -E "^(dash|vendor|client)$" | paste -sd, -)
    python3 "$G" --repo "$ROOT" --checks "$msg_checks" --no-files --pr-body "$msg" --quiet-ok || {
      echo "copy-guard: reword the commit message without client, person or vendor names or dashes" >&2; exit 1; }
    ;;
  *) echo "usage: local-hook.sh pre-commit|commit-msg FILE" >&2; exit 2 ;;
esac
