#!/usr/bin/env node
/**
 * Repeated-correction deterministic checks (ANL-94 Item 1).
 * Complements copy-guard (em dashes, retired prices) and check-client-leaks.
 * Zero external dependencies; runs directly on Node 26+.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const NODE_FLOOR = "26.15.1";
export const PNPM_FLOOR = "12.30.1";

const GLOBAL_INSTALL_RE =
  /\b(?:npm\s+(?:install|i|add)\s+(?:[^\n]*\s)?(?:-g|--global)(?:\s|$)|pnpm\s+(?:add|install|i)\s+(?:[^\n]*\s)?(?:-g|--global)(?:\s|$)|yarn\s+global\s+add\b)/;
// Absolute home paths: /home/<name>. Generic CI and container account names are allowed;
// any other literal account name is a hardcoded personal home path.
const HOME_PATH_RE = /\/home\/([A-Za-z0-9_][A-Za-z0-9_.-]*)/g;
const GENERIC_HOME_NAMES = new Set(["runner", "box", "ubuntu", "node", "user", "dev", "example"]);
const NODE_ENV_RE = /(?:^|[\s"'])NODE_VERSION\s*[:=]\s*["']?v?(\d+(?:\.\d+){0,2})["']?/;
const NODE_ACTION_RE = /node-version\s*:\s*["']?v?(\d+(?:\.\d+){0,2})["']?/;
const PNPM_ENV_RE = /(?:^|[\s"'])PNPM_VERSION\s*[:=]\s*["']?(\d+(?:\.\d+){0,2})["']?/;
const PKG_MGR_PNPM_RE = /"packageManager"\s*:\s*"pnpm@(\d+(?:\.\d+){0,2})/;

const SKIP_BASENAMES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]);
const SKIP_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tgz",
  ".gz",
  ".tar",
  ".wasm",
  ".lock",
]);

export function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => Number.parseInt(n, 10));
  const pb = String(b).split(".").map((n) => Number.parseInt(n, 10));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return null;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

function isBelow(found, floor) {
  const cmp = compareVersions(found, floor);
  return cmp !== null && cmp < 0;
}

export function checkLine(file, line, text, opts = {}) {
  const nodeFloor = opts.nodeFloor ?? NODE_FLOOR;
  const pnpmFloor = opts.pnpmFloor ?? PNPM_FLOOR;
  const out = [];

  const gm = GLOBAL_INSTALL_RE.exec(text);
  if (gm) {
    out.push({
      severity: "fail",
      file,
      line,
      rule: "no-global-install",
      found: gm[0].trim(),
      expected: "standalone or project-local binary (no global package install)",
    });
  }

  for (const m of text.matchAll(HOME_PATH_RE)) {
    const name = (m[1] ?? "").replace(/\.+$/, "");
    if (GENERIC_HOME_NAMES.has(name)) continue;
    out.push({
      severity: "fail",
      file,
      line,
      rule: "no-hardcoded-user-home",
      found: "hardcoded absolute home path /home/<account>",
      expected: "portable home reference ($HOME, ~, or a /home/<placeholder> form)",
    });
    break;
  }

  const nm = NODE_ENV_RE.exec(text) ?? NODE_ACTION_RE.exec(text);
  if (nm?.[1] && isBelow(nm[1], nodeFloor)) {
    out.push({
      severity: "fail",
      file,
      line,
      rule: "runtime-floor-guard",
      found: `Node ${nm[1]}`,
      expected: `Node >= ${nodeFloor}`,
    });
  }

  const pm = PNPM_ENV_RE.exec(text) ?? PKG_MGR_PNPM_RE.exec(text);
  if (pm?.[1] && isBelow(pm[1], pnpmFloor)) {
    out.push({
      severity: "fail",
      file,
      line,
      rule: "runtime-floor-guard",
      found: `pnpm ${pm[1]}`,
      expected: `pnpm >= ${pnpmFloor}`,
    });
  }

  return out;
}

export function checkPackageJsonText(file, text, opts = {}) {
  const pnpmFloor = opts.pnpmFloor ?? PNPM_FLOOR;
  const out = [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;

  for (const section of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const deps = parsed[section];
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string") continue;
      const norm = spec.trim().toLowerCase();
      if (norm === "latest" || norm === "*") {
        out.push({
          severity: "fail",
          file,
          line: 1,
          rule: "no-wildcard-latest",
          found: `${section}.${name}="${spec}"`,
          expected: "explicit pinned version (no wildcard or latest)",
        });
      }
    }
  }

  if (typeof parsed.packageManager === "string") {
    const m = /^pnpm@(\d+(?:\.\d+){0,2})/.exec(parsed.packageManager);
    if (m?.[1] && isBelow(m[1], pnpmFloor)) {
      out.push({
        severity: "fail",
        file,
        line: 1,
        rule: "runtime-floor-guard",
        found: `packageManager=${parsed.packageManager}`,
        expected: `pnpm >= ${pnpmFloor}`,
      });
    }
  }

  return out;
}

export function checkVersionPinFile(file, text, opts = {}) {
  const nodeFloor = opts.nodeFloor ?? NODE_FLOOR;
  const trimmed = text.trim().replace(/^v/, "");
  if (/^\d+(?:\.\d+){0,2}$/.test(trimmed) && isBelow(trimmed, nodeFloor)) {
    return [
      {
        severity: "fail",
        file,
        line: 1,
        rule: "runtime-floor-guard",
        found: `Node ${trimmed}`,
        expected: `Node >= ${nodeFloor}`,
      },
    ];
  }
  return [];
}

export function parseAddedLinesDiff(diffText) {
  const results = [];
  let currentFile = "";
  let lineNo = 0;

  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith("+++ b/")) {
      currentFile = raw.slice(6);
      continue;
    }
    if (raw.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (!currentFile) continue;
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      results.push({ file: currentFile, line: lineNo, text: raw.slice(1) });
      lineNo += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      lineNo += 1;
    }
  }
  return results;
}

function isExcluded(relPath, excludePrefixes) {
  const norm = relPath.replace(/\\/g, "/");
  return excludePrefixes.some(
    (p) => norm === p || norm.startsWith(p.endsWith("/") ? p : `${p}/`),
  );
}

export function scanGitDiff(repoDir, baseRef, opts = {}) {
  const root = resolve(repoDir);
  const excludePrefixes = opts.excludePrefixes ?? [];
  const diffText = execFileSync(
    "git",
    ["diff", "--unified=0", "--no-color", `${baseRef}...HEAD`],
    { cwd: root, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );

  const findings = [];
  const touchedPackageJson = new Set();
  const touchedPinFiles = new Set();

  for (const entry of parseAddedLinesDiff(diffText)) {
    const base = entry.file.split("/").pop() ?? entry.file;
    if (SKIP_BASENAMES.has(base) || SKIP_EXTS.has(extname(base).toLowerCase())) continue;
    if (isExcluded(entry.file, excludePrefixes)) continue;
    if (base === "package.json") touchedPackageJson.add(entry.file);
    if (base === ".nvmrc" || base === ".node-version") touchedPinFiles.add(entry.file);
    findings.push(...checkLine(entry.file, entry.line, entry.text, opts));
  }

  for (const rel of touchedPackageJson) {
    try {
      findings.push(...checkPackageJsonText(rel, readFileSync(join(root, rel), "utf8"), opts));
    } catch {
      // deleted or unreadable
    }
  }
  for (const rel of touchedPinFiles) {
    try {
      findings.push(...checkVersionPinFile(rel, readFileSync(join(root, rel), "utf8"), opts));
    } catch {
      // deleted or unreadable
    }
  }

  return findings;
}

function renderTable(findings) {
  const rows = [
    "| severity | file | line | rule | found | expected |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const f of findings) {
    rows.push(
      `| ${[f.severity, f.file, String(f.line), f.rule, f.found, f.expected]
        .map((x) => x.split("|").join("/"))
        .join(" | ")} |`,
    );
  }
  return rows.join("\n");
}

function main(argv) {
  let repo = ".";
  let diffBase = "";
  let summaryFile = "";
  const excludePrefixes = ["scripts/validate/__tests__"];

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "--repo") {
      i += 1;
      repo = argv[i] ?? ".";
    } else if (a === "--diff-base") {
      i += 1;
      diffBase = argv[i] ?? "";
    } else if (a === "--summary-file") {
      i += 1;
      summaryFile = argv[i] ?? "";
    } else if (a === "--exclude") {
      i += 1;
      if (argv[i]) excludePrefixes.push(argv[i]);
    } else if (a === "--added-lines-only") {
      // default behavior for --diff-base
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "usage: node scripts/validate/deterministic-checks.mjs --repo DIR --diff-base REF [--summary-file FILE]\n",
      );
      return 0;
    } else {
      process.stderr.write(`error: unknown argument ${a}\n`);
      return 2;
    }
  }

  if (!diffBase) {
    process.stderr.write("error: --diff-base REF is required\n");
    return 2;
  }

  const findings = scanGitDiff(repo, diffBase, { excludePrefixes });
  if (findings.length > 0) {
    process.stdout.write(`${renderTable(findings)}\n`);
  }
  if (summaryFile) {
    const body =
      findings.length === 0 ? "All deterministic checks passed.\n" : `${renderTable(findings)}\n`;
    appendFileSync(summaryFile, `### Deterministic checks\n\n${body}\n`);
  }
  process.stderr.write(`deterministic-checks: ${findings.length} failing\n`);
  return findings.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
