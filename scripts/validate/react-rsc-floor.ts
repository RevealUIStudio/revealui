#!/usr/bin/env tsx

/**
 * React RSC CVE Floor Validation
 *
 * Enforces the React RSC security floor, including CVE-2026-126187
 * (GHSA-xqc2-xf4c-x3h3). The current 19.2 release line is patched in
 * 19.2.9; the 19.3 line requires 19.3.1.
 * https://github.com/react/react/security/advisories/GHSA-xqc2-xf4c-x3h3
 *
 * Rules:
 *   1. react, react-dom, and react-server-dom-webpack must each RESOLVE at
 *      >=19.2.9. Resolved versions come from node_modules/.pnpm metadata,
 *      not declared ranges, so catalog drift or a pnpm override below the
 *      floor is caught.
 *   2. All resolved copies of the three must be ONE identical version:
 *      skew between react and its server-dom binding is itself a failure
 *      mode for the RSC flight protocol.
 *   3. A package absent from the dependency graph passes (absence is not
 *      exposure). The router and RSC POC currently depend on the binding.
 *
 * Source: internal RSC-router design re-audit (2026-07-04), finding F8.
 *
 * @dependencies
 * - node:fs - File system operations
 * - node:path - Path manipulation
 * - node:url - import.meta.url to filesystem path
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Patched floor for the workspace 19.2 release line (CVE-2026-126187). */
export const REACT_RSC_FLOOR = '19.2.9';

/** The flight-protocol trio that must clear the floor in lockstep. */
export const LOCKSTEP_PACKAGES = ['react', 'react-dom', 'react-server-dom-webpack'] as const;

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release suffix (e.g. "canary-abc"), null for stable releases. */
  prerelease: string | null;
}

function isAllDigits(segment: string): boolean {
  if (segment.length === 0) return false;
  for (const char of segment) {
    if (char < '0' || char > '9') return false;
  }
  return true;
}

/**
 * Structured semver parse (no regex, per repo convention): strip build
 * metadata (+) and pre-release (-), then require exactly three numeric
 * dot-separated core segments.
 */
export function parseVersion(version: string): ParsedVersion | null {
  const plusIndex = version.indexOf('+');
  const withoutBuild = plusIndex === -1 ? version : version.slice(0, plusIndex);
  const dashIndex = withoutBuild.indexOf('-');
  const core = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex);
  const prerelease = dashIndex === -1 ? null : withoutBuild.slice(dashIndex + 1);

  const segments = core.split('.');
  if (segments.length !== 3) return null;
  const [majorRaw, minorRaw, patchRaw] = segments;
  if (majorRaw === undefined || minorRaw === undefined || patchRaw === undefined) return null;
  if (!(isAllDigits(majorRaw) && isAllDigits(minorRaw) && isAllDigits(patchRaw))) return null;

  return {
    major: Number.parseInt(majorRaw, 10),
    minor: Number.parseInt(minorRaw, 10),
    patch: Number.parseInt(patchRaw, 10),
    prerelease,
  };
}

/**
 * Compare parsed versions. A pre-release orders BEFORE its stable release
 * (19.2.4-canary < 19.2.4) per semver, which the floor check depends on.
 * Ordering BETWEEN two pre-releases of the same core is plain string
 * comparison; floor and lockstep verdicts never depend on it.
 */
export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  if (a.prerelease < b.prerelease) return -1;
  if (a.prerelease > b.prerelease) return 1;
  return 0;
}

/**
 * Read the active pnpm installation graph, then verify its package manifests.
 * pnpm retains obsolete directories after updates; those are cache entries,
 * not installed dependencies. The installed lockfile (not the source lockfile
 * or declared ranges) identifies the live versions. Missing metadata or a
 * missing active manifest fails closed.
 */
export function collectResolvedVersions(root: string = ROOT): Map<string, string[]> {
  const virtualStore = join(root, 'node_modules', '.pnpm');
  if (!existsSync(virtualStore)) {
    throw new Error(
      `pnpm virtual store not found at ${virtualStore} - run pnpm install first; ` +
        'resolved versions cannot be verified without it',
    );
  }

  const installedLockfile = join(virtualStore, 'lock.yaml');
  if (!existsSync(installedLockfile)) {
    throw new Error('pnpm installed lockfile is missing - run pnpm install first');
  }
  const installed: unknown = parse(readFileSync(installedLockfile, 'utf8'));
  if (
    typeof installed !== 'object' ||
    installed === null ||
    !('snapshots' in installed) ||
    typeof installed.snapshots !== 'object' ||
    installed.snapshots === null ||
    Array.isArray(installed.snapshots)
  ) {
    throw new Error('pnpm installed dependency snapshots are missing or invalid');
  }
  const active = new Set<string>();
  for (const snapshot of Object.keys(installed.snapshots)) {
    if (!LOCKSTEP_PACKAGES.some((name) => snapshot.startsWith(`${name}@`))) continue;
    const peerStart = snapshot.indexOf('(');
    active.add(peerStart === -1 ? snapshot : snapshot.slice(0, peerStart));
  }
  const verified = new Set<string>();

  const found = new Map<string, Set<string>>();
  for (const name of LOCKSTEP_PACKAGES) {
    found.set(name, new Set());
  }

  for (const entry of readdirSync(virtualStore)) {
    const name = LOCKSTEP_PACKAGES.find((candidate) => entry.startsWith(`${candidate}@`));
    if (!name) continue;
    const manifestPath = join(virtualStore, entry, 'node_modules', name, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    if (manifest.name === name && typeof manifest.version === 'string') {
      const id = `${name}@${manifest.version}`;
      if (!active.has(id)) continue;
      found.get(name)?.add(manifest.version);
      verified.add(id);
    }
  }
  for (const id of active) {
    if (!verified.has(id)) {
      throw new Error(`Active pnpm dependency ${id} has no installed manifest - run pnpm install`);
    }
  }

  return new Map([...found].map(([name, versions]) => [name, [...versions].sort()]));
}

export type FloorViolationRule = 'below-floor' | 'version-skew' | 'unparseable-version';

export interface FloorViolation {
  rule: FloorViolationRule;
  detail: string;
}

export interface FloorReport {
  violations: FloorViolation[];
  /** One human-readable line per tracked package: resolved versions or absence. */
  summary: string[];
}

function mustParse(version: string): ParsedVersion {
  const parsed = parseVersion(version);
  if (!parsed) throw new Error(`unparseable version constant: ${version}`);
  return parsed;
}

const FLOOR_PARSED = mustParse(REACT_RSC_FLOOR);

export function evaluateFloor(resolved: ReadonlyMap<string, readonly string[]>): FloorReport {
  const violations: FloorViolation[] = [];
  const summary: string[] = [];
  const distinctVersions = new Set<string>();
  const presentLines: string[] = [];

  for (const name of LOCKSTEP_PACKAGES) {
    const versions = resolved.get(name) ?? [];
    if (versions.length === 0) {
      summary.push(
        `${name}: absent from the dependency graph, skipped (guard engages when it lands)`,
      );
      continue;
    }
    summary.push(`${name}: ${versions.join(', ')}`);
    presentLines.push(`${name}=${versions.join(',')}`);

    for (const version of versions) {
      distinctVersions.add(version);
      const parsed = parseVersion(version);
      if (!parsed) {
        violations.push({
          rule: 'unparseable-version',
          detail:
            `${name}@${version} is not parseable semver; ` +
            `the >=${REACT_RSC_FLOOR} floor cannot be verified against it`,
        });
        continue;
      }
      // 19.3.0 is also affected even though it sorts above the 19.2 floor.
      const requiredFloor = parsed.major === 19 && parsed.minor === 3 ? '19.3.1' : REACT_RSC_FLOOR;
      const floor = requiredFloor === REACT_RSC_FLOOR ? FLOOR_PARSED : mustParse(requiredFloor);
      if (compareVersions(parsed, floor) < 0) {
        violations.push({
          rule: 'below-floor',
          detail:
            `${name}@${version} resolves below ${requiredFloor}, required for ` +
            'CVE-2026-126187 (GHSA-xqc2-xf4c-x3h3) and the prior React RSC CVE series',
        });
      }
    }
  }

  if (distinctVersions.size > 1) {
    violations.push({
      rule: 'version-skew',
      detail:
        'react / react-dom / react-server-dom-webpack must resolve to one identical version ' +
        `(RSC flight-protocol lockstep); found ${distinctVersions.size} distinct: ` +
        presentLines.join('; '),
    });
  }

  return { violations, summary };
}

function main(): void {
  process.stdout.write('Validating React RSC CVE floor (resolved versions)...\n\n');

  let resolved: Map<string, string[]>;
  try {
    resolved = collectResolvedVersions();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`validate:react-floor FAIL\n${message}\n`);
    process.exit(1);
  }

  const { violations, summary } = evaluateFloor(resolved);

  for (const line of summary) {
    process.stdout.write(`  ${line}\n`);
  }

  if (violations.length > 0) {
    for (const violation of violations) {
      process.stderr.write(`  [${violation.rule}] ${violation.detail}\n`);
    }
    process.stderr.write(
      '\nReact RSC CVE floor: FAIL - hold react, react-dom, and react-server-dom-webpack ' +
        `at >=${REACT_RSC_FLOOR}, lockstep-exact (GHSA-xqc2-xf4c-x3h3; 19.3 requires >=19.3.1)\n`,
    );
    process.exit(1);
  }

  process.stdout.write(
    `\nReact RSC CVE floor: PASS (floor ${REACT_RSC_FLOOR}, lockstep verified)\n`,
  );
}

const isMainModule = process.argv[1] ? import.meta.url === `file://${process.argv[1]}` : false;
if (isMainModule) main();
