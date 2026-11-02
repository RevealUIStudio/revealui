#!/usr/bin/env tsx

/**
 * Version Policy Validation
 *
 * Enforces that all version bumps go through changesets and workflows.
 * Prevents manual version strings, wildcard ranges, and loose peer deps.
 *
 * Rules:
 *   1. OSS internal deps MUST use `workspace:*` (enforced by syncpack)
 *   2. Pro peer deps MUST use caret ranges pinned to published versions (^x.y.z)
 *   3. No bare `*` version specifiers anywhere (security vulnerability)
 *   4. No `>=` or `>` ranges in peerDependencies (too loose, breaks reproducibility)
 *   5. All publishable packages must have a valid semver version field
 *   6. Public runtime dependencies cannot require private workspace packages
 *   7. npm aliases identify their published target with an exact version
 *
 * @dependencies
 * - node:fs - File system operations
 * - node:path - Path manipulation
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..', '..');

// Pro packages are gitignored in the public repo  -  use ^x.y.z, not workspace:*
const PRO_PACKAGES = new Set(['@revealui/ai', '@revealui/harnesses']);

// External @revealui/* packages published from other repos  -  use ^x.y.z, NOT workspace:*.
// These are NOT in the local pnpm workspace; their source of truth is a separate repo.
// Per docs/decisions/2026-05-03-revealcoin-manifest-transport.md §Phase 4, the manifest
// package lives in ~/revealfleet/revealcoin/packages/manifest/ and is consumed cross-repo via npm.
const EXTERNAL_REVEALUI_PACKAGES = new Set(['@revealui/revealcoin-manifest']);

export interface Violation {
  file: string;
  rule: string;
  detail: string;
}

export interface PackageSource {
  file: string;
  manifest: {
    name?: string;
    version?: string;
    private?: boolean;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
}

/** Resolve the published target, not the local import name of an npm alias. */
export function dependencyTarget(name: string, specifier: string): string | null {
  if (specifier.startsWith('file:') || specifier.startsWith('link:')) return null;
  if (specifier.startsWith('npm:')) {
    const alias = specifier.slice(4);
    const separator = alias.lastIndexOf('@');
    return (separator > 0 ? alias.slice(0, separator) : alias) || null;
  }
  if (!specifier.startsWith('workspace:')) return name;
  const alias = specifier.slice(10);
  if (['*', '^', '~'].includes(alias) || /^[~^]?\d/.test(alias)) return name;
  // Relative workspace aliases need an explicit owner path contract. Refuse
  // them here instead of assuming that the import name identifies the target.
  if (alias.startsWith('.') || alias.startsWith('/') || alias.includes('\\')) return null;
  const separator = alias.lastIndexOf('@');
  return (separator > 0 ? alias.slice(0, separator) : alias) || null;
}

/** Every public runtime edge must resolve without a private workspace package. */
export function validatePublicationDependencies(packages: PackageSource[]): Violation[] {
  const workspaceNames = new Set(packages.map(({ manifest }) => manifest.name));
  const privateNames = new Set(
    packages.filter(({ manifest }) => manifest.private).map(({ manifest }) => manifest.name),
  );
  const violations: Violation[] = [];
  for (const { file, manifest } of packages) {
    if (manifest.private) continue;
    for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      for (const [name, specifier] of Object.entries(manifest[kind] ?? {})) {
        const target = dependencyTarget(name, specifier);
        if (
          target === null ||
          (specifier.startsWith('workspace:') && !workspaceNames.has(target))
        ) {
          violations.push({
            file,
            rule: 'publishable-dependency-closure',
            detail: `${kind}.${name} = "${specifier}" has a local or unresolved dependency target; use an explicit published dependency`,
          });
        } else if (privateNames.has(target)) {
          violations.push({
            file,
            rule: 'publishable-dependency-closure',
            detail: `${kind}.${name} = "${specifier}" resolves to private workspace package "${target}"; repair the owning dependency before release`,
          });
        }
      }
    }
  }
  return violations;
}

function collectPackageJsonPaths(): string[] {
  const paths: string[] = [join(ROOT, 'package.json')];

  for (const dir of ['apps', 'packages']) {
    const base = join(ROOT, dir);
    if (!statSync(base, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of readdirSync(base)) {
      const pkgJson = join(base, entry, 'package.json');
      if (statSync(pkgJson, { throwIfNoEntry: false })?.isFile()) {
        paths.push(pkgJson);
      }
    }
  }

  return paths;
}

export function collectPackageSources(): PackageSource[] {
  return collectPackageJsonPaths().map((path) => ({
    file: relative(ROOT, path),
    manifest: JSON.parse(readFileSync(path, 'utf8')) as PackageSource['manifest'],
  }));
}

export function validateVersionPolicy(packages: PackageSource[]): Violation[] {
  const violations = validatePublicationDependencies(packages);
  for (const pkg of packages) checkPackage(pkg, violations);
  return violations;
}

function checkPackage(source: PackageSource, violations: Violation[]): void {
  const { file: rel, manifest: pkg } = source;

  const name = pkg.name as string | undefined;
  const version = pkg.version as string | undefined;
  const isPrivate = pkg.private === true;

  // Rule 5: publishable packages must have valid semver
  if (!isPrivate && name?.startsWith('@revealui/')) {
    if (!(version && /^\d+\.\d+\.\d+/.test(version))) {
      violations.push({
        file: rel,
        rule: 'valid-semver',
        detail: `Publishable package "${name}" has invalid version: "${version ?? 'missing'}"`,
      });
    }
  }

  // Check all dependency types
  const depTypes = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ] as const;
  for (const depType of depTypes) {
    const deps = pkg[depType] as Record<string, string> | undefined;
    if (!deps) continue;

    for (const [dep, range] of Object.entries(deps)) {
      const target = dependencyTarget(dep, range) ?? dep;
      if (range.startsWith('npm:')) {
        const aliasVersion = range.slice(range.lastIndexOf('@') + 1);
        if (
          range.slice(4).lastIndexOf('@') <= 0 ||
          !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(aliasVersion)
        ) {
          violations.push({
            file: rel,
            rule: 'exact-npm-alias',
            detail: `${depType}.${dep} = "${range}" must identify a published package and exact version`,
          });
        }
      }

      // Publication closure and alias pinning cover optional dependencies;
      // retain the established scope of the other version-policy rules.
      if (depType === 'optionalDependencies') continue;
      // Rule 3: no bare * wildcards (workspace:* is fine, bare * is not)
      if (range === '*') {
        violations.push({
          file: rel,
          rule: 'no-wildcard',
          detail: `${depType}.${dep} = "*" — use a pinned version or workspace:*`,
        });
      }

      // Rule 4: no >= or > in @revealui peerDependencies (too loose)
      // Ecosystem tools (typescript, vite, react, etc.) legitimately use broad ranges
      if (depType === 'peerDependencies' && target.startsWith('@revealui/') && /^>=?/.test(range)) {
        violations.push({
          file: rel,
          rule: 'no-loose-peer-range',
          detail: `${depType}.${dep} = "${range}" — use ^x.y.z for reproducible installs`,
        });
      }

      // Rule 2: Pro package deps must use caret ranges.
      // Accepted forms: "^x.y.z" (explicit) or "workspace:^" (pnpm resolves locally, publishes as ^version)
      if (PRO_PACKAGES.has(target)) {
        const isValidProRange = range.startsWith('^') || range === 'workspace:^';
        if (!isValidProRange) {
          violations.push({
            file: rel,
            rule: 'pro-peer-use-range',
            detail: `${dep} = "${range}" — Pro packages must use ^x.y.z or workspace:^ (not workspace:*)`,
          });
        }
      }

      // Rule 2b: External @revealui/* packages must use caret ranges (they're not in this workspace).
      if (EXTERNAL_REVEALUI_PACKAGES.has(target)) {
        if (!range.startsWith('^')) {
          violations.push({
            file: rel,
            rule: 'external-use-range',
            detail: `${dep} = "${range}" — external @revealui/* packages must use ^x.y.z (cross-repo, not workspace)`,
          });
        }
      }

      // Rule 1 (informational): internal OSS deps should use workspace:*
      // This is primarily enforced by syncpack, but we flag it here too
      if (
        target.startsWith('@revealui/') &&
        !PRO_PACKAGES.has(target) &&
        !EXTERNAL_REVEALUI_PACKAGES.has(target) &&
        depType !== 'peerDependencies' &&
        range !== 'workspace:*'
      ) {
        violations.push({
          file: rel,
          rule: 'workspace-protocol',
          detail: `${depType}.${dep} = "${range}" — internal OSS packages must use workspace:*`,
        });
      }
    }
  }
}

function main(): void {
  console.log('Validating version policy...\n');

  const packages = collectPackageSources();
  const violations = validateVersionPolicy(packages);

  if (violations.length === 0) {
    console.log(`  ✓ ${packages.length} package.json files checked — all clean\n`);
    console.log('Version policy: PASS');
  } else {
    console.log(`  ✗ ${violations.length} violation(s) found:\n`);
    for (const v of violations) {
      console.log(`  [${v.rule}] ${v.file}`);
      console.log(`    ${v.detail}\n`);
    }
    console.log('Version policy: FAIL');
    console.log('\nAll version changes must go through changesets:');
    console.log('  pnpm changeset          # create a changeset');
    console.log('  pnpm changeset:version  # apply version bumps');
    console.log(
      '  OSS publication: owner runs Actions > Release OSS Packages (release.yml on main, OIDC/npm-publish)',
    );
    console.log('  Pro publication: canonical OIDC capability remains tracked under GAP-501');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
