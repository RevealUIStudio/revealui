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
