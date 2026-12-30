import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function markers(rel: string): string[] {
  const data = JSON.parse(readFileSync(path.join(repoRoot, rel), 'utf8')) as { markers?: unknown };
  if (!Array.isArray(data.markers)) throw new Error(`${rel} has no markers array`);
  return data.markers.map(String);
}

const gateCopy = markers('scripts/validate/security-paths.shared.json');
const packageCopy = markers('packages/security/src/security-paths.shared.json');

describe('security path marker parity', () => {
  it('keeps the gate copy and the package copy identical', () => {
    expect(packageCopy).toEqual(gateCopy);
  });

  it('has no duplicate markers', () => {
    expect(new Set(gateCopy).size).toBe(gateCopy.length);
  });

  it.each([
    '.github/workflows/pr-event-relay',
    '.github/workflows/trusted-gate-judge',
    'scripts/ci/publish-check',
    'scripts/ci/resolve-relay-pr',
    '.github/workflows/trusted-reviewer',
    'apps/review-controller/',
    '.github/workflows/db-backup',
    'scripts/db-backup/',
  ])('covers %s in both copies', (marker) => {
    expect(gateCopy).toContain(marker);
    expect(packageCopy).toContain(marker);
  });
});
