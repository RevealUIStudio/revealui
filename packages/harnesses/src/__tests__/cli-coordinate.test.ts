import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const loader = resolve(packageRoot, '../../node_modules/tsx/dist/loader.mjs');
let root: string;
function board(id: string): string {
  return `# Workboard\n\n## Agents\n\n| id | env | task | files | updated |\n|---|---|---|---|---|\n| ${id} | terminal | fixture | | 2026-01-01T00:00:00Z |\n`;
}
function run() {
  return spawnSync(
    process.execPath,
    ['--import', loader, join(packageRoot, 'src/cli.ts'), 'coordinate', '--project', root],
    { encoding: 'utf8', timeout: 15_000 },
  );
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'revealui-coordinate-'));
  mkdirSync(join(root, '.claude'));
  writeFileSync(join(root, '.claude/workboard.md'), board('historical-adapter'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('reads native coordination without modifying or consuming the adapter board', () => {
  mkdirSync(join(root, '.revealui'));
  const path = join(root, '.revealui/workboard.md');
  writeFileSync(path, board('native-session'));
  const nativeBefore = readFileSync(path);
  const vendorBefore = readFileSync(join(root, '.claude/workboard.md'));
  const result = run();
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('native-session');
  expect(result.stdout).not.toContain('historical-adapter');
  expect(readFileSync(path)).toEqual(nativeBefore);
  expect(readFileSync(join(root, '.claude/workboard.md'))).toEqual(vendorBefore);
}, 20_000);

it('reports missing native coordination without falling back or claiming idle', () => {
  const result = run();
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('workboard.md');
  expect(result.stdout).not.toContain('historical-adapter');
  expect(result.stdout).not.toContain('no active agents');
}, 20_000);
