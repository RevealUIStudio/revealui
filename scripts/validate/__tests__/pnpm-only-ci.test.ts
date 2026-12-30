import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');

// package.json declares devEngines.packageManager pnpm with onFail error, so npm
// and npx refuse to run in this repo (EBADDEVENGINES). CI and release scripts
// must call pnpm exec, pnpm dlx or pnpm view instead.
const NPM_SUBCOMMANDS = new Set(['install', 'i', 'ci', 'run', 'exec', 'view', 'publish', 'dlx']);

function files(dir: string, ext: string): string[] {
  return readdirSync(join(root, dir))
    .filter((name) => name.endsWith(ext))
    .map((name) => join(dir, name));
}

function npmInvocations(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue;
    const words = trimmed.split(' ').filter((word) => word.length > 0);
    words.forEach((word, index) => {
      if (word === 'npx') found.push(trimmed);
      if (word === 'npm' && NPM_SUBCOMMANDS.has(words[index + 1] ?? '')) found.push(trimmed);
    });
  }
  return found;
}

describe('CI and release scripts never call npm or npx', () => {
  const targets = [...files('.github/workflows', '.yml'), ...files('scripts/ci', '.sh')];

  it('finds the files it is meant to scan', () => {
    expect(targets.length).toBeGreaterThan(20);
  });

  it('detects an npx call on a run line', () => {
    expect(npmInvocations('        run: npx playwright test')).toHaveLength(1);
    expect(npmInvocations('# npx playwright test')).toHaveLength(0);
  });

  it.each(targets)('%s has no npm or npx invocation', (file) => {
    expect(npmInvocations(readFileSync(join(root, file), 'utf8'))).toEqual([]);
  });
});
