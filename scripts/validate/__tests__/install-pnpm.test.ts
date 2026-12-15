import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');

function scriptVersion(): string | undefined {
  const text = readFileSync(join(root, 'scripts/docker/install-pnpm.sh'), 'utf8');
  const line = text.split('\n').find((l) => l.startsWith('PNPM_VERSION='));
  return line?.slice('PNPM_VERSION='.length).trim();
}

describe('scripts/docker/install-pnpm.sh', () => {
  it('installs the pnpm version that package.json packageManager pins', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      packageManager?: string;
    };
    const pinned = manifest.packageManager?.split('@')[1]?.split('+')[0];
    expect(pinned).toBeTruthy();
    expect(scriptVersion()).toBe(pinned);
  });
});

describe('.dockerignore', () => {
  it('lets scripts/docker/install-pnpm.sh into the build context', () => {
    const lines = readFileSync(join(root, '.dockerignore'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    const reinclude = lines.indexOf('!scripts/docker/install-pnpm.sh');
    expect(reinclude).toBeGreaterThan(-1);
    // Each exclusion of an ancestor must come before the re-include that follows it.
    expect(lines.indexOf('scripts/*')).toBeGreaterThan(-1);
    expect(lines.indexOf('!scripts/docker')).toBeGreaterThan(lines.indexOf('scripts/*'));
    expect(lines.indexOf('scripts/docker/*')).toBeGreaterThan(lines.indexOf('!scripts/docker'));
    expect(reinclude).toBeGreaterThan(lines.indexOf('scripts/docker/*'));
    // A bare "scripts" line would exclude the directory itself and defeat the re-include.
    expect(lines).not.toContain('scripts');
  });
});
