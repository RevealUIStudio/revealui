import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  collectResolvedVersions,
  compareVersions,
  evaluateFloor,
  LOCKSTEP_PACKAGES,
  parseVersion,
  REACT_RSC_FLOOR,
} from '../react-rsc-floor';

function resolvedMap(entries: Record<string, readonly string[]>): Map<string, readonly string[]> {
  return new Map(Object.entries(entries));
}

describe('parseVersion', () => {
  it('parses a stable release', () => {
    expect(parseVersion('19.2.7')).toEqual({ major: 19, minor: 2, patch: 7, prerelease: null });
  });

  it('parses a pre-release suffix', () => {
    expect(parseVersion('19.2.4-canary-abc123')).toEqual({
      major: 19,
      minor: 2,
      patch: 4,
      prerelease: 'canary-abc123',
    });
  });

  it('ignores build metadata', () => {
    expect(parseVersion('19.2.4+build.5')).toEqual({
      major: 19,
      minor: 2,
      patch: 4,
      prerelease: null,
    });
  });

  it('rejects cores that are not exactly three segments', () => {
    expect(parseVersion('19.2')).toBeNull();
    expect(parseVersion('19.2.4.1')).toBeNull();
    expect(parseVersion('')).toBeNull();
  });

  it('rejects non-numeric segments', () => {
    expect(parseVersion('19.2.x')).toBeNull();
    expect(parseVersion('19.2.7a')).toBeNull();
    expect(parseVersion('workspace:*')).toBeNull();
  });
});

describe('compareVersions', () => {
  function mustParseForTest(version: string) {
    const parsed = parseVersion(version);
    if (!parsed) throw new Error(`test version must parse: ${version}`);
    return parsed;
  }

  function cmp(a: string, b: string): number {
    return compareVersions(mustParseForTest(a), mustParseForTest(b));
  }

  it('orders by major, minor, patch', () => {
    expect(cmp('18.9.9', '19.0.0')).toBeLessThan(0);
    expect(cmp('19.1.9', '19.2.0')).toBeLessThan(0);
    expect(cmp('19.2.3', '19.2.4')).toBeLessThan(0);
    expect(cmp('19.3.0', '19.2.4')).toBeGreaterThan(0);
  });

  it('treats identical stable versions as equal', () => {
    expect(cmp('19.2.4', '19.2.4')).toBe(0);
  });

  it('orders a pre-release BEFORE its stable release (the semver rule the floor depends on)', () => {
    expect(cmp('19.2.4-canary-1', '19.2.4')).toBeLessThan(0);
    expect(cmp('19.2.4', '19.2.4-canary-1')).toBeGreaterThan(0);
  });
});

describe('evaluateFloor', () => {
  it('pins the floor constant to the final fix of the CVE-2026-126187', () => {
    // Lowering this constant is a security decision, not a refactor: the
    // test forces any such change to touch this file and say why.
    expect(REACT_RSC_FLOOR).toBe('19.2.9');
    expect([...LOCKSTEP_PACKAGES]).toEqual(['react', 'react-dom', 'react-server-dom-webpack']);
  });

  it('passes when all three resolve lockstep above the floor', () => {
    const report = evaluateFloor(
      resolvedMap({
        react: ['19.2.10'],
        'react-dom': ['19.2.10'],
        'react-server-dom-webpack': ['19.2.10'],
      }),
    );
    expect(report.violations).toEqual([]);
  });

  it('passes at exactly the floor (boundary)', () => {
    const report = evaluateFloor(
      resolvedMap({
        react: ['19.2.9'],
        'react-dom': ['19.2.9'],
        'react-server-dom-webpack': ['19.2.9'],
      }),
    );
    expect(report.violations).toEqual([]);
  });

  it('passes with react-server-dom-webpack absent (pre-router-0.4.0 state) and says so', () => {
    const report = evaluateFloor(
      resolvedMap({ react: ['19.2.10'], 'react-dom': ['19.2.10'], 'react-server-dom-webpack': [] }),
    );
    expect(report.violations).toEqual([]);
    const skipLine = report.summary.find((line) => line.startsWith('react-server-dom-webpack'));
    expect(skipLine).toContain('absent');
  });

  it('passes vacuously when none of the three are installed (absence is not exposure)', () => {
    expect(evaluateFloor(new Map<string, string[]>()).violations).toEqual([]);
  });

  it('fails every resolution below the floor and names the CVE series', () => {
    const report = evaluateFloor(
      resolvedMap({
        react: ['19.2.3'],
        'react-dom': ['19.2.3'],
        'react-server-dom-webpack': ['19.2.3'],
      }),
    );
    const belowFloor = report.violations.filter((violation) => violation.rule === 'below-floor');
    expect(belowFloor).toHaveLength(3);
    expect(belowFloor[0]?.detail).toContain('CVE-2026-126187');
  });

  it('fails a pre-release of the floor version (19.2.9-canary is below 19.2.9)', () => {
    const report = evaluateFloor(
      resolvedMap({
        react: ['19.2.9'],
        'react-dom': ['19.2.9'],
        'react-server-dom-webpack': ['19.2.9-canary-abc'],
      }),
    );
    expect(report.violations.map((violation) => violation.rule)).toContain('below-floor');
  });

  it('fails lockstep skew even when every version clears the floor', () => {
    const report = evaluateFloor(
      resolvedMap({
        react: ['19.2.10'],
        'react-dom': ['19.2.9'],
        'react-server-dom-webpack': ['19.2.10'],
      }),
    );
    expect(report.violations).toHaveLength(1);
    expect(report.violations[0]?.rule).toBe('version-skew');
    expect(report.violations[0]?.detail).toContain('react-dom=19.2.9');
  });

  it('fails when one package resolves to multiple versions (skew within a package)', () => {
    const report = evaluateFloor(
      resolvedMap({
        react: ['19.2.10', '19.3.0'],
        'react-dom': ['19.2.10'],
        'react-server-dom-webpack': [],
      }),
    );
    expect(report.violations.map((violation) => violation.rule)).toContain('version-skew');
  });

  it.each(['19.2.8', '19.3.0', '19.3.1-canary-abc'])(
    'rejects an affected release even in lockstep: %s',
    (version) => {
      const report = evaluateFloor(
        resolvedMap(Object.fromEntries(LOCKSTEP_PACKAGES.map((name) => [name, [version]]))),
      );
      expect(
        report.violations.filter((violation) => violation.rule === 'below-floor'),
      ).toHaveLength(3);
    },
  );

  it('accepts the patched 19.3 release in lockstep', () => {
    expect(
      evaluateFloor(
        resolvedMap(Object.fromEntries(LOCKSTEP_PACKAGES.map((name) => [name, ['19.3.1']]))),
      ).violations,
    ).toEqual([]);
  });

  it('fails closed on an unparseable resolved version', () => {
    const report = evaluateFloor(resolvedMap({ react: ['not-semver'] }));
    expect(report.violations.map((violation) => violation.rule)).toContain('unparseable-version');
  });
});

describe('collectResolvedVersions', () => {
  const temporaryRoots: string[] = [];
  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function installedFixture(activeVersions: string[], storedVersions: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'react-floor-'));
    temporaryRoots.push(root);
    const store = join(root, 'node_modules/.pnpm');
    mkdirSync(store, { recursive: true });
    writeFileSync(
      join(store, 'lock.yaml'),
      JSON.stringify({
        snapshots: Object.fromEntries(activeVersions.map((version) => [`react@${version}`, {}])),
      }),
    );
    for (const version of storedVersions) {
      const directory = join(store, `react@${version}`, 'node_modules/react');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'react', version }));
    }
    return root;
  }

  it('ignores obsolete cached copies outside the installed graph', () => {
    const root = installedFixture(['19.2.9'], ['19.2.8', '19.2.9']);
    expect(collectResolvedVersions(root).get('react')).toEqual(['19.2.9']);
  });

  it('still rejects an active vulnerable copy alongside a patched copy', () => {
    const root = installedFixture(['19.2.8', '19.2.9'], ['19.2.8', '19.2.9']);
    const report = evaluateFloor(collectResolvedVersions(root));
    expect(report.violations.map((violation) => violation.rule)).toContain('below-floor');
  });

  it('fails closed when an active package is missing from disk', () => {
    const root = installedFixture(['19.2.9'], ['19.2.8']);
    expect(() => collectResolvedVersions(root)).toThrow('no installed manifest');
  });

  it('fails closed without installed dependency metadata', () => {
    const root = installedFixture(['19.2.9'], ['19.2.9']);
    rmSync(join(root, 'node_modules/.pnpm/lock.yaml'));
    expect(() => collectResolvedVersions(root)).toThrow('installed lockfile');
  });

  it('reads react from the real pnpm virtual store (pnpm-layout drift guard)', () => {
    // If the .pnpm directory layout ever changes shape, the collector would
    // report every package absent and the floor would pass vacuously. react
    // is always installed in this repo, so an empty result means collector
    // drift, not a react-free workspace.
    const resolved = collectResolvedVersions();
    const reactVersions = resolved.get('react') ?? [];
    expect(reactVersions.length).toBeGreaterThan(0);
    for (const version of reactVersions) {
      expect(parseVersion(version)).not.toBeNull();
    }
  });

  it('throws (fail-closed) when the virtual store is missing', () => {
    expect(() => collectResolvedVersions('scripts/validate/__tests__/no-such-root')).toThrow(
      'pnpm install',
    );
  });
});
