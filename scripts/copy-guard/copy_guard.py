#!/usr/bin/env python3
"""copy_guard.py: blocking copy checks for public repos. Standard library only.

Checks (pick with --checks, comma separated; default all):
  dash    em dash U+2014 and en dash U+2013 in text and copy files
  vendor  vendor or competitor tool company names, loaded from VENDOR_NAME_PATTERNS (fail closed in CI)
  client  client, prospect or person names, loaded from CLIENT_LEAK_PATTERNS (fail closed in CI)
  price   retired prices and tier names from retired-prices.txt (literal list is fine: not secret)

Exit codes: 0 clean, 1 violations, 2 setup error (missing pattern source, bad config).
Names are never printed. A hit prints the file, line, rule id and a fix.
"""
import argparse
import json
import os
import subprocess
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from copy_guard_lib import (  # noqa: E402
    BINARY_EXT, DASH_KINDS, GitSource, any_glob, decode, is_text_bytes, load_lines, load_secret_patterns,
)

HERE = os.path.dirname(os.path.abspath(__file__))
ALL_CHECKS = ["dash", "vendor", "client", "price"]
HISTORICAL_RE = re.compile(r"\bHISTORICAL\b")


def parse_args(argv):
    p = argparse.ArgumentParser(description="Blocking copy checks (dash, vendor, client, price).")
    p.add_argument("paths", nargs="*", help="limit to these files (pre-commit and local use)")
    p.add_argument("--repo", default=os.getcwd(), help="repository root (default: cwd)")
    p.add_argument("--rev", help="scan this commit instead of the working tree")
    p.add_argument("--diff-base", help="only scan files added, copied, modified or renamed between this ref and the scanned tree (PR mode)")
    p.add_argument("--added-lines-only", action="store_true",
                   help="with --diff-base: dash, vendor and price findings count only on lines the change adds (a baseline-free ratchet); client findings always count in full")
    p.add_argument("--no-files", action="store_true", help="scan only the PR title, body and commit messages, not repository files")
    p.add_argument("--checks", default=",".join(ALL_CHECKS))
    p.add_argument("--text-globs", default=os.path.join(HERE, "copy-guard-text-globs.txt"))
    p.add_argument("--name-globs", default=os.path.join(HERE, "copy-guard-name-globs.txt"))
    p.add_argument("--public-copy-globs", default=os.path.join(HERE, "copy-guard-public-copy-globs.txt"),
                   help="paths that count as public copy for the vendor check (vendor names in code are legitimate)")
    p.add_argument("--retired-list", default=os.path.join(HERE, "retired-prices.txt"))
    p.add_argument("--historical-marker", default="HISTORICAL", help="a path containing this text is exempt from the price check")
    p.add_argument("--pr-title", default=None, help="pull request title to scan (client and vendor checks)")
    p.add_argument("--pr-body", default=None, help="pull request body to scan")
    p.add_argument("--pr-title-env", default=None, help="env var that holds the pull request title")
    p.add_argument("--pr-body-env", default=None, help="env var that holds the pull request body")
    p.add_argument("--commit-range", nargs=2, metavar=("BASE", "HEAD"), help="scan commit messages in BASE..HEAD")
    p.add_argument("--commits", action="store_true", help="scan the HEAD commit message")
    p.add_argument("--json", action="store_true")
    p.add_argument("--quiet-ok", action="store_true", help="print nothing when clean")
    return p.parse_args(argv)


def load_globs(path):
    return load_lines(path)


def load_retired(path):
    out = []
    for line in load_lines(path):
        parts = line.split("|")
        if len(parts) < 2 or not parts[1]:
            raise ValueError(f"retired list line is not id|literal|fix: {line!r}")
        out.append({"id": parts[0].strip(), "literal": parts[1], "fix": parts[2].strip() if len(parts) > 2 else "use the current offer"})
    return out


def is_historical_path(path, marker):
    if marker and marker in path:
        return True
    return any(seg.upper() == "HISTORICAL" for seg in path.split("/"))


def scan_text_lines(text, needles):
    """needles: list of (rule_id, literal, fix, klass). Yields (line_no, rule_id, fix, klass, matched_kind)."""
    for i, line in enumerate(text.splitlines(), 1):
        for rule_id, literal, fix, klass in needles:
            if literal in line:
                yield i, rule_id, fix, klass


def main(argv):
    a = parse_args(argv)
    checks = [c.strip() for c in a.checks.split(",") if c.strip()]
    for c in checks:
        if c not in ALL_CHECKS:
            sys.stderr.write(f"[copy-guard] error: unknown check {c}\n")
            return 2
    in_ci = os.environ.get("CI") == "true" or os.environ.get("GITHUB_ACTIONS") == "true"
    src = GitSource(a.repo, a.rev)
    try:
        public_globs = load_globs(a.public_copy_globs)
        text_globs = load_globs(a.text_globs)
        name_globs = load_globs(a.name_globs)
        retired = load_retired(a.retired_list) if "price" in checks else []
    except (OSError, ValueError) as exc:
        sys.stderr.write(f"[copy-guard] error: {exc}\n")
        return 2

    # pattern sources
    client_pats, vendor_pats = [], []
    setup_errors = []
    if "client" in checks:
        client_pats, st = load_secret_patterns(
            "CLIENT_LEAK_PATTERNS", os.path.join(a.repo, ".client-name-watchlist.local"), "client", True, in_ci)
        if st != "ok":
            setup_errors.append(
                "[copy-guard] error: CLIENT_LEAK_PATTERNS is empty or unset. Fix: pass the org Actions secret CLIENT_LEAK_PATTERNS "
                "(CI) or create the gitignored .client-name-watchlist.local (local). Refusing to report a clean scan.")
    if "vendor" in checks:
        vendor_pats, st = load_secret_patterns(
            "VENDOR_NAME_PATTERNS", os.path.join(a.repo, ".vendor-name-watchlist.local"), "vendor", True, in_ci)
        if st != "ok":
            setup_errors.append(
                "[copy-guard] error: VENDOR_NAME_PATTERNS is empty or unset. Fix: pass the org Actions secret VENDOR_NAME_PATTERNS "
                "(CI) or create the gitignored .vendor-name-watchlist.local (local). Refusing to report a clean scan.")
    if setup_errors:
        for e in setup_errors:
            sys.stderr.write(e + "\n")
        return 2

    # needles per class
    dash_needles = []
    if "dash" in checks:
        dash_needles = [("dash-em", "\u2014", "replace the em dash with a comma, colon, period or restructure the sentence", "dash"),
                        ("dash-en", "\u2013", "replace the en dash with a hyphen or the word to", "dash")]
    def opaque(klass, pat):
        # Entry index only, like scripts/check-client-leaks.sh in CI: nothing derived from the secret reaches the log.
        return f"{klass}-entry-{pat['index']}"

    vendor_needles = [(opaque("vendor", p), p["literal"], "remove or genericize the vendor or competitor name in public copy", "vendor") for p in vendor_pats]
    client_needles = [(opaque("client", p), p["literal"], "remove the name or use generic wording such as buyer, agency client or end-client", "client") for p in client_pats]
    price_needles = [(r["id"], r["literal"], r["fix"], "price") for r in retired]

    try:
        files = src.list_files(a.paths or None)
        if a.diff_base:
            # with --rev compare commit to commit; without it compare the base to the working tree (tracked changes)
            dcmd = ["git", "-C", a.repo, "diff", "--name-only", "-z", "--diff-filter=ACMR", a.diff_base] + ([a.rev] if a.rev else [])
            changed = subprocess.run(dcmd, capture_output=True)
            if changed.returncode != 0:
                raise RuntimeError("cannot diff against " + a.diff_base + ": " + changed.stderr.decode("utf-8", "replace").strip())
            names = {p for p in changed.stdout.decode("utf-8", "replace").split("\0") if p}
            files = [f for f in files if f in names]
    except RuntimeError as exc:
        sys.stderr.write(f"[copy-guard] error: {exc}\n")
        return 2

    added = None
    if a.added_lines_only:
        if not a.diff_base:
            sys.stderr.write("[copy-guard] error: --added-lines-only needs --diff-base BASE\n")
            return 2
        added = {}
        ucmd = ["git", "-C", a.repo, "diff", "-U0", "--no-color", "--diff-filter=ACMR", a.diff_base] + ([a.rev] if a.rev else [])
        res = subprocess.run(ucmd, capture_output=True)
        if res.returncode != 0:
            sys.stderr.write("[copy-guard] error: cannot diff against " + a.diff_base + "\n")
            return 2
        cur = None
        for ln in res.stdout.decode("utf-8", "replace").splitlines():
            if ln.startswith("+++ "):
                cur = ln[6:] if ln.startswith("+++ b/") else None
                if cur is not None:
                    added.setdefault(cur, set())
            elif ln.startswith("@@") and cur is not None:
                m = re.match(r"@@ -\S+ \+(\d+)(?:,(\d+))? @@", ln)
                if m:
                    start = int(m.group(1)); cnt = int(m.group(2)) if m.group(2) is not None else 1
                    added[cur].update(range(start, start + cnt))

    if a.no_files:
        files = []

    findings = []  # dicts
    seen = set()
    for path in files:
        norm = path.replace(os.sep, "/")
        in_text = any_glob(norm, text_globs)
        in_names = any_glob(norm, name_globs)
        if not (in_text or in_names or any_glob(norm, public_globs)):
            continue
        if os.path.splitext(norm)[1].lower() in BINARY_EXT:
            continue
        try:
            data = src.read(norm)
        except RuntimeError:
            continue
        if data is None or not is_text_bytes(data):
            continue
        text = decode(data)
        if text is None:
            continue
        needles = []
        if in_text:
            needles += dash_needles
        if any_glob(norm, public_globs):
            needles += vendor_needles
        # the retired price list, its README and fixtures name retired prices on purpose
        if (in_text or any_glob(norm, public_globs)) and not is_historical_path(norm, a.historical_marker) \
                and not norm.startswith("scripts/copy-guard/"):
            needles += price_needles
        if in_names:
            needles += client_needles
        if not needles:
            continue
        for line_no, rule_id, fix, klass in scan_text_lines(text, needles):
            key = (norm, line_no, rule_id)
            if key in seen:
                continue
            seen.add(key)
            if added is not None and klass != "client" and line_no not in added.get(norm, set()):
                continue
            findings.append({"where": norm, "line": line_no, "rule": rule_id, "check": klass, "fix": fix})

    # PR title and body, and commit messages: client and vendor names, dashes
    extra = []
    title = a.pr_title if a.pr_title is not None else (os.environ.get(a.pr_title_env) if a.pr_title_env else None)
    body = a.pr_body if a.pr_body is not None else (os.environ.get(a.pr_body_env) if a.pr_body_env else None)
    if title is not None:
        extra.append(("pr-title", title))
    if body is not None:
        extra.append(("pr-body", body))
    if a.commit_range or a.commits:
        try:
            msgs = src.log_messages(*(a.commit_range or (None, None)), rev=a.rev)
        except RuntimeError as exc:
            sys.stderr.write(f"[copy-guard] error: {exc}\n")
            return 2
        for sha, msg in msgs:
            extra.append((f"commit-message:{sha[:12]}", msg))
    for where, text in extra:
        needles = vendor_needles + client_needles + dash_needles + price_needles
        for line_no, rule_id, fix, klass in scan_text_lines(text, needles):
            findings.append({"where": where, "line": line_no, "rule": rule_id, "check": klass, "fix": fix})

    counts = {}
    for f in findings:
        counts[f["check"]] = counts.get(f["check"], 0) + 1

    if a.json:
        print(json.dumps({"violations": len(findings), "counts": counts,
                          "entries": [{k: f[k] for k in ("where", "line", "rule", "check", "fix")} for f in findings]}))
    else:
        for f in findings:
            print(f"[{f['check']}:{f['rule']}] {f['where']}:{f['line']}: fix: {f['fix']}")
        if findings:
            sys.stderr.write(f"[copy-guard] FAIL: {len(findings)} violation(s) " +
                             ", ".join(f"{k}={v}" for k, v in sorted(counts.items())) + "\n")
        elif not a.quiet_ok:
            print("[copy-guard] OK: no violations for checks: " + ",".join(checks))
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
