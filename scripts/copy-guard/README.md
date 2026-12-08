# copy-guard

Blocking copy checks for public repos. Plain Python 3 standard library, no AI, no network, read only.

| Check | Looks for | Source of the list | Fails closed when the list is missing |
| --- | --- | --- | --- |
| dash | em dash U+2014 and en dash U+2013 in text and copy files | none | n/a |
| vendor | vendor or competitor tool company names in public copy | org secret VENDOR_NAME_PATTERNS | yes |
| client | client, prospect or person names in any file, PR title, PR body and commit messages | org secret CLIENT_LEAK_PATTERNS | yes |
| price | retired prices and tier names in non-HISTORICAL docs and copy | retired-prices.txt (not secret) | n/a |

Run `python3 scripts/copy-guard/copy_guard.py --help` for the flags. Exit 0 clean, 1 violations, 2 setup error.
A finding prints the file, line, a rule id and the fix. It never prints a matched name. Vendor and client rule ids carry only the entry index of the pattern line (for example `client-entry-3`), counted over pattern lines only. Nothing derived from the secret reaches a log.

## Pattern secrets

Secret format, one line per name: `tag|literal|reason`. A tag that starts with vendor, competitor, client, prospect, person or contact sets the class.
Never put a list in this repo, in a gitleaks rule, or in .leakignore. Locally, a gitignored `.client-name-watchlist.local` or `.vendor-name-watchlist.local`
in the repo root is read when the env var is unset (never in CI).

## Dashes and retired prices on a legacy tree

Existing files hold many dashes. CI runs with `--diff-base BASE --added-lines-only`, so only lines a change adds can fail. Clean a file when you touch it.
A path with a HISTORICAL segment is exempt from the price check.

## Where it runs

CI: `.github/workflows/copy-guard.yml`, the push-only `.github/workflows/copy-guard-vendor.yml`, and an added push-only step in the existing "Client / prospect name leak scan" job.

- Dashes and retired prices run on pull requests and pushes. They use no secret.
- Vendor names (VENDOR_NAME_PATTERNS) run in `copy-guard-vendor.yml`, a workflow triggered only by push to test and main. The client name check of commit messages (CLIENT_LEAK_PATTERNS) runs on pushes only. Pull request jobs never receive a pattern secret, the same rule as the client leak scan.
- Pull request time vendor and client name checks need a workflow_run publisher like `check-client-leaks-publisher.yml`. That is a follow-up.
- The checker is loaded from the base commit on pull requests and from the pushed commit on pushes, so a pull request cannot change the checker that grades it.

## Optional local hook

Call it from .husky/pre-commit and commit-msg (pre-commit runs dash and price on staged files, plus client and vendor when a local watchlist exists):

    bash scripts/copy-guard/local-hook.sh pre-commit
    bash scripts/copy-guard/local-hook.sh commit-msg "$1"

## Tests

    bash scripts/copy-guard/test-copy-guard.sh

The test uses invented names only.
