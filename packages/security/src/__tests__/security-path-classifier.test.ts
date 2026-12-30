import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifySecurityPaths,
  classifySecurityPathsAtApiLimit,
  MAX_CLASSIFIABLE_SECURITY_PATHS,
  SECURITY_PATH_CLASSIFIER_VERSION,
  SECURITY_PATH_MARKERS,
} from '../security-path-classifier.js';

describe('shared security path classifier', () => {
  it('uses the canonical marker list and identifies its classifier version', () => {
    expect(SECURITY_PATH_CLASSIFIER_VERSION).toBe('shared-security-paths-v1');
    expect(SECURITY_PATH_MARKERS).toContain('packages/security/');
    expect(classifySecurityPaths(['apps/marketing/page.tsx'])).toEqual([]);
    expect(classifySecurityPaths(['packages/security/credentials.ts'])).toEqual([
      'packages/security/credentials.ts',
    ]);
  });

  it('classifies validator data, the validator runner, and the main CI workflow', () => {
    const paths = [
      'scripts/validate/raw-sql-allowlist.json',
      'scripts/sync/secret-paths.ts',
      'scripts/ci/run-base-validators.mjs',
      '.github/workflows/ci.yml',
    ];
    for (const marker of paths) {
      expect(SECURITY_PATH_MARKERS).toContain(marker);
    }
    expect(classifySecurityPaths(paths)).toEqual(paths);
  });

  it('does not classify files that sit next to those markers', () => {
    expect(
      classifySecurityPaths([
        'scripts/validate/raw-sql.ts',
        'scripts/sync/secret-path-drift.ts',
        'scripts/cleanup/run-base-validators.ts',
        '.github/workflows/deploy-test.yml',
      ]),
    ).toEqual([]);
  });

  it('fails closed at the changed-file API ceiling', () => {
    expect(
      classifySecurityPathsAtApiLimit(['docs/readme.md'], MAX_CLASSIFIABLE_SECURITY_PATHS),
    ).toEqual(['(file list at the API ceiling: unclassifiable, failing closed)']);
    expect(classifySecurityPathsAtApiLimit(['docs/readme.md'], Number.NaN)).toEqual([
      '(file list count is invalid: unclassifiable, failing closed)',
    ]);
  });
});

describe('security path marker copies', () => {
  const read = (relative: string): unknown =>
    JSON.parse(readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8'));
  const markersOf = (value: unknown): unknown =>
    typeof value === 'object' && value !== null && 'markers' in value ? value.markers : undefined;

  it('keeps the gate copy identical to the canonical classifier copy', () => {
    const canonical = markersOf(read('../security-paths.shared.json'));
    const gate = markersOf(read('../../../../scripts/validate/security-paths.shared.json'));
    expect(Array.isArray(canonical)).toBe(true);
    expect(gate).toEqual(canonical);
    expect(new Set(canonical as string[]).size).toBe((canonical as string[]).length);
  });

  it('locks the reviewer, its workflow, local actions, and CI scripts', () => {
    const paths = [
      'apps/review-controller/src/trusted-reviewer.ts',
      'apps/review-controller/src/review-provider.ts',
      '.github/workflows/trusted-reviewer.yml',
      '.github/actions/review-controller-postgres/action.yml',
      'scripts/ci/trusted-gate-judge.mjs',
      'scripts/ci/__tests__/run-base-validators.test.ts',
      '.github/workflows/trusted-gate-judge.yml',
      '.github/workflows/pr-event-relay.yml',
      'scripts/ci/resolve-relay-pr.mjs',
      'scripts/ci/publish-check.mjs',
    ];
    expect(classifySecurityPaths(paths)).toEqual(paths);
    expect(classifySecurityPaths(['apps/review-controllers/readme.md'])).toEqual([]);
  });
});
