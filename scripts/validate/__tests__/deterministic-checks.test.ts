import { describe, expect, it } from 'vitest';
import {
  checkLine,
  checkPackageJsonText,
  checkVersionPinFile,
  compareVersions,
  parseAddedLinesDiff,
} from '../deterministic-checks.mjs';

describe('deterministic-checks (ANL-94 Item 1)', () => {
  it('compares dotted semver values numerically', () => {
    expect(compareVersions('26.15.1', '26.15.1')).toBe(0);
    expect(compareVersions('26.15.0', '26.15.1')).toBe(-1);
    expect(compareVersions('12.30.1', '12.29.0')).toBe(1);
    expect(compareVersions('12.30', '12.30.0')).toBe(0);
  });

  it('blocks global package installs in added lines', () => {
    expect(checkLine('ci.yml', 1, 'npm install -g pnpm@12.30.1').map((f) => f.rule)).toContain(
      'no-global-install',
    );
    expect(checkLine('ci.yml', 2, 'pnpm add -g tsx').map((f) => f.rule)).toContain(
      'no-global-install',
    );
    expect(checkLine('ci.yml', 3, 'yarn global add vercel').map((f) => f.rule)).toContain(
      'no-global-install',
    );
    expect(checkLine('ci.yml', 4, 'pnpm install --frozen-lockfile')).toEqual([]);
  });

  it('blocks hardcoded absolute home paths and allows portable or generic ones', () => {
    // Built at runtime so this test file holds no literal absolute home path.
    const home = '/' + 'home/';
    expect(
      checkLine('docs/setup.md', 5, `cd ${home}alice-dev/revealui`).map((f) => f.rule),
    ).toEqual(['no-hardcoded-user-home']);
    expect(checkLine('docs/setup.md', 6, `cd ${home}bob/revealui`).map((f) => f.rule)).toEqual([
      'no-hardcoded-user-home',
    ]);
    for (const ok of [
      '$HOME/revealui',
      '~/revealui',
      `${home}<user>/revealui`,
      `${home}runner/work`,
      `${home}box/work`,
      `${home}ubuntu`,
    ]) {
      expect(checkLine('docs/setup.md', 7, `cd ${ok}`), ok).toEqual([]);
    }
  });

  it('enforces Node >= 26.15.1 and pnpm >= 12.30.1 floors', () => {
    expect(checkLine('ci.yml', 1, 'NODE_VERSION: 26.15.0').map((f) => f.rule)).toEqual([
      'runtime-floor-guard',
    ]);
    expect(checkLine('ci.yml', 2, 'NODE_VERSION: 26.15.1')).toEqual([]);
    expect(checkLine('ci.yml', 3, 'PNPM_VERSION: 12.29.0').map((f) => f.rule)).toEqual([
      'runtime-floor-guard',
    ]);
    expect(checkLine('ci.yml', 4, 'PNPM_VERSION: 12.30.1')).toEqual([]);
    expect(checkVersionPinFile('.nvmrc', '26.15.0\n').map((f) => f.rule)).toEqual([
      'runtime-floor-guard',
    ]);
    expect(checkVersionPinFile('.nvmrc', '26.15.1\n')).toEqual([]);
  });

  it('blocks wildcard latest/* dependency specs and low packageManager in package.json', () => {
    const badPkg = JSON.stringify({
      name: 'sample',
      packageManager: 'pnpm@12.29.0',
      dependencies: { react: 'latest' },
      devDependencies: { vitest: '*' },
    });
    expect(checkPackageJsonText('package.json', badPkg).map((f) => f.rule)).toEqual([
      'no-wildcard-latest',
      'no-wildcard-latest',
      'runtime-floor-guard',
    ]);

    const okPkg = JSON.stringify({
      name: 'sample',
      packageManager: 'pnpm@12.30.1',
      dependencies: { react: '19.2.9' },
    });
    expect(checkPackageJsonText('package.json', okPkg)).toEqual([]);
  });

  it('extracts added lines from unified=0 diffs', () => {
    const diff = [
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -10,0 +11,2 @@',
      '+first added',
      '+second added',
    ].join('\n');
    expect(parseAddedLinesDiff(diff)).toEqual([
      { file: 'README.md', line: 11, text: 'first added' },
      { file: 'README.md', line: 12, text: 'second added' },
    ]);
  });
});
