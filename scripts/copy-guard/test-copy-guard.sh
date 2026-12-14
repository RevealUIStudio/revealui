#!/usr/bin/env bash
# Fixture test for copy_guard.py. Uses synthetic names only (never a real client or vendor name).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
G="$HERE/copy_guard.py"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok() { pass=$((pass+1)); echo "PASS $1"; }
bad() { fail=$((fail+1)); echo "FAIL $1"; }
expect_rc() { local want=$1 name=$2; shift 2; "$@" >/dev/null 2>&1; local got=$?; [ "$got" = "$want" ] && ok "$name (rc=$got)" || bad "$name (want $want got $got)"; }

cd "$T" || exit
git init -q -b main repo && cd repo || exit
git config user.email t@example.invalid && git config user.name t
mkdir -p docs/HISTORICAL src content; touch src/.keep content/.keep docs/HISTORICAL/.keep
printf 'Clean copy.\nSecond line.\n' > docs/clean.md
git add -A && git commit -qm base

# synthetic pattern sources
export CLIENT_LEAK_PATTERNS=$'client-fix-01|Zorblax Holdings|synthetic client\nperson-fix-01|Quenby Marlow|synthetic person'
export VENDOR_NAME_PATTERNS=$'vendor-fix-01|Frobozz Widgets|synthetic vendor'

expect_rc 0 "clean repo, all checks" env -u CI python3 "$G" --repo . --checks dash,vendor,client,price

# dash
printf 'Clean copy.\nA \xe2\x80\x94 B\nC \xe2\x80\x93 D\n' > docs/clean.md
expect_rc 1 "dash em and en caught" python3 "$G" --repo . --checks dash
python3 "$G" --repo . --checks dash --json | python3 -c "import json,sys;d=json.load(sys.stdin);assert d['violations']==2 and set(e['rule'] for e in d['entries'])=={'dash-em','dash-en'}" && ok "dash counts em=1 en=1" || bad "dash counts"
# diff-base: only files changed against the base are scanned
git checkout -q -- docs/clean.md
printf 'Old \xe2\x80\x94 dash kept in the base.\n' > docs/old.md
git add -A && git commit -qm "base with an old dash"
expect_rc 0 "diff-base ignores an old dash in an unchanged file" python3 "$G" --repo . --checks dash --diff-base HEAD
printf 'New \xe2\x80\x94 dash.\n' > docs/new.md
git add -A
expect_rc 1 "dash in a changed file caught with --diff-base" python3 "$G" --repo . --checks dash --diff-base HEAD
expect_rc 1 "added-lines-only catches an added dash" python3 "$G" --repo . --checks dash --diff-base HEAD --added-lines-only
git reset -q --hard HEAD; git clean -fdq
printf 'Old \xe2\x80\x94 dash kept in the base.\nA fresh line.\n' > docs/old.md; git add -A
expect_rc 0 "added-lines-only ignores a dash on an untouched line of a changed file" python3 "$G" --repo . --checks dash --diff-base HEAD --added-lines-only
expect_rc 1 "same change without --added-lines-only fails on the whole file" python3 "$G" --repo . --checks dash --diff-base HEAD
git reset -q --hard HEAD; git clean -fdq
mkdir -p src content

# vendor and client: fail closed when the pattern source is missing
expect_rc 2 "vendor fails closed without VENDOR_NAME_PATTERNS" env -u VENDOR_NAME_PATTERNS CI=true python3 "$G" --repo . --checks vendor
expect_rc 2 "client fails closed without CLIENT_LEAK_PATTERNS" env -u CLIENT_LEAK_PATTERNS CI=true python3 "$G" --repo . --checks client

printf 'We integrate with Frobozz Widgets today.\n' > content/v.md
expect_rc 1 "vendor name in public copy caught" python3 "$G" --repo . --checks vendor
out=$(python3 "$G" --repo . --checks vendor 2>&1)
echo "$out" | grep -q 'Frobozz' && bad "vendor name leaked into output" || ok "vendor name not printed in output"
echo "$out" | grep -q 'vendor-entry-1' && ok "vendor finding carries the entry index" || bad "vendor finding entry index missing"
echo "$out" | grep -q 'vendor-fix' && bad "vendor tag leaked into output" || ok "vendor tag not printed in output"
rm content/v.md
printf 'const x = "Frobozz Widgets";\n' > src/adapter.ts
expect_rc 0 "vendor name in code outside public copy is ignored" python3 "$G" --repo . --checks vendor
rm src/adapter.ts

printf 'Prepared for Zorblax Holdings.\n' > docs/c.md
expect_rc 1 "client name in a doc caught" python3 "$G" --repo . --checks client
printf 'x = 1  # Quenby Marlow\n' > src/fixture.py
rm docs/c.md
expect_rc 1 "person name in a fixture file caught" python3 "$G" --repo . --checks client
rm src/fixture.py
expect_rc 1 "client name in PR title caught" python3 "$G" --repo . --checks client --pr-title "Add notes for Zorblax Holdings"
expect_rc 1 "client name in PR body caught" python3 "$G" --repo . --checks client --pr-body "mentions Zorblax Holdings"
git commit -q --allow-empty -m "chore: tidy Zorblax Holdings notes"
expect_rc 1 "client name in a commit message caught" python3 "$G" --repo . --checks client --commits
out=$(python3 "$G" --repo . --checks client --commits 2>&1)
echo "$out" | grep -qi 'zorblax' && bad "client name leaked into output" || ok "client name not printed in output"
echo "$out" | grep -q 'client-fix\|person-fix' && bad "client tag leaked into output" || ok "client tag not printed in output"
# entry index counts pattern lines only: a leading comment and blank line do not shift it
out=$(CLIENT_LEAK_PATTERNS=$'# comment\n\nclient-fix-01|Zorblax Holdings|synthetic client\nperson-fix-01|Quenby Marlow|synthetic person' python3 "$G" --repo . --checks client --pr-title "about Quenby Marlow" 2>&1)
echo "$out" | grep -q 'client-entry-2' && ok "entry index skips comments and blank lines" || bad "entry index off: $out"
expect_rc 1 "--commit-range finds the message" python3 "$G" --repo . --checks client --no-files --commit-range HEAD~1 HEAD
git reset -q --hard HEAD~1
expect_rc 0 "--no-files skips repository files" python3 "$G" --repo . --checks dash --no-files

# retired prices
printf 'Pro Perpetual $1,499 once. Max $799/year.\n' > content/p.md
expect_rc 1 "retired prices caught" python3 "$G" --repo . --checks price
printf 'Pro Perpetual $1,499 once.\n' > docs/HISTORICAL/old.md
rm content/p.md
expect_rc 0 "retired price in a HISTORICAL path is exempt" python3 "$G" --repo . --checks price
rm -r docs/HISTORICAL; mkdir -p docs/HISTORICAL scripts/copy-guard
printf 'Pro Perpetual $1,499 once.\n' > scripts/copy-guard/retired-prices.txt
expect_rc 0 "retired price list under scripts/copy-guard is exempt from the price check" python3 "$G" --repo . --checks price
rm -r scripts

# output hygiene for dashes in the tool's own messages
python3 "$G" --help | grep -q $'\xe2\x80\x94\|\xe2\x80\x93' && bad "help text has a dash" || ok "help text has no em or en dash"

echo "passed=$pass failed=$fail"
[ "$fail" = 0 ]
