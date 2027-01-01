import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');

// Dummy literal only, built at runtime so this file never holds it whole.
const LITERAL = ['zzqx', 'dummy', 'literal', '7731'].join('-');
const REASON = ['fixture', 'reason', 'text'].join(' ');
const PATTERN_LINE = `dummy-tag|${LITERAL}|${REASON}`;
const LIST_NAME = '.client-name-watchlist.local';

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway repo root holding a copy of the scanner, as the script resolves REPO_ROOT. */
function fixture(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'client-leak-'));
  roots.push(root);
  mkdirSync(path.join(root, 'scripts'));
  copyFileSync(
    path.join(repoRoot, 'scripts/check-client-leaks.sh'),
    path.join(root, 'scripts/check-client-leaks.sh'),
  );
  writeFileSync(path.join(root, 'clean.txt'), 'nothing to see here\n');
  return root;
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

function scan(
  root: string,
  opts: { ci: boolean; patterns?: string; json?: boolean; args?: string[] },
): { status: number | null; out: string } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root };
  if (opts.ci) env.CI = 'true';
  if (opts.patterns !== undefined) env.CLIENT_LEAK_PATTERNS = opts.patterns;
  if (opts.json) env.LEAK_JSON = '1';
  const result = spawnSync('bash', ['scripts/check-client-leaks.sh', ...(opts.args ?? [])], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function git(root: string, ...args: string[]): void {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  expect(result.status).toBe(0);
}

describe('client leak scanner in CI', () => {
  it('passes a clean tree', () => {
    const root = fixture();
    expect(scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] }).status).toBe(0);
  });

  it('fails closed without the pattern secret', () => {
    const root = fixture();
    expect(scan(root, { ci: true, args: [root] }).status).toBe(2);
    expect(scan(root, { ci: true, patterns: ' \n', args: [root] }).status).toBe(2);
  });

  it('reports a hit with the pattern entry index and file:line only', () => {
    const root = fixture();
    put(root, 'docs/page.md', `line one\nmentions ${LITERAL} here\n`);
    const result = scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`[CLIENT-LEAK:entry 1] ${root}/docs/page.md:2`);
    expect(result.out.includes('dummy-tag')).toBe(false);
    expect(result.out.includes(LITERAL)).toBe(false);
    expect(result.out.includes(REASON)).toBe(false);
  });

  it('counts pattern entries only, skipping blank lines and comments', () => {
    const root = fixture();
    const other = ['zzqx', 'other', 'literal', '9910'].join('-');
    const patterns = `# header comment\n\n${PATTERN_LINE}\n# mid comment\nother-tag|${other}|${REASON}\n`;
    put(root, 'a.txt', `${other}\n`);
    put(root, 'b.txt', `${LITERAL}\n`);
    const result = scan(root, { ci: true, patterns, args: [root] });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`[CLIENT-LEAK:entry 1] ${root}/b.txt:1`);
    expect(result.out).toContain(`[CLIENT-LEAK:entry 2] ${root}/a.txt:1`);
    for (const secretText of ['dummy-tag', 'other-tag', LITERAL, other, REASON]) {
      expect(result.out.includes(secretText)).toBe(false);
    }
  });

  it('keeps JSON output to the pattern entry index and location', () => {
    const root = fixture();
    put(root, 'a.txt', `${LITERAL}\n`);
    const result = scan(root, { ci: true, patterns: PATTERN_LINE, json: true, args: [root] });
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.out.trim().split('\n').pop() ?? '{}');
    expect(parsed.violations).toBe(1);
    expect(parsed.entries).toEqual([{ entry: 1, file: `${root}/a.txt`, line: 1 }]);
    expect(result.out.includes('dummy-tag')).toBe(false);
    expect(result.out.includes(LITERAL)).toBe(false);
    expect(result.out.includes(REASON)).toBe(false);
  });

  it.each(['dist', 'build', 'coverage'])('scans files inside a %s directory', (dir) => {
    const root = fixture();
    put(root, `pkg/${dir}/bundle.js`, `${LITERAL}\n`);
    const result = scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`pkg/${dir}/bundle.js:1`);
  });

  it('still skips dependency directories such as node_modules', () => {
    const root = fixture();
    put(root, 'node_modules/dep/index.js', `${LITERAL}\n`);
    expect(scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] }).status).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)(
    'fails closed when grep hits a real error such as an unreadable file',
    () => {
      const root = fixture();
      put(root, 'locked.txt', 'nothing\n');
      chmodSync(path.join(root, 'locked.txt'), 0o000);
      const result = scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] });
      chmodSync(path.join(root, 'locked.txt'), 0o644);
      expect(result.status).toBe(2);
      expect(result.out).toContain('grep failed with exit 2 on pattern entry 1');
    },
  );

  it('treats grep exit 1 (no match) as a clean scan', () => {
    const root = fixture();
    expect(scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] }).status).toBe(0);
  });

  it('fails when a pattern list file sits in a subdirectory, without printing it', () => {
    const root = fixture();
    put(root, `sub/deep/${LIST_NAME}`, `${PATTERN_LINE}\n`);
    const result = scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`sub/deep/${LIST_NAME}`);
    expect(result.out.includes(LITERAL)).toBe(false);
  });

  it('fails when a pattern list file sits at the scan root, even an empty one', () => {
    const root = fixture();
    put(root, LIST_NAME, '');
    expect(scan(root, { ci: true, patterns: PATTERN_LINE, args: [root] }).status).toBe(1);
  });
});

describe('client leak scanner outside CI', () => {
  it('skips the exact local pattern list at the repo root', () => {
    const root = fixture();
    put(root, LIST_NAME, `${PATTERN_LINE}\n`);
    expect(scan(root, { ci: false }).status).toBe(0);
    expect(scan(root, { ci: false, args: ['.'] }).status).toBe(0);
    expect(scan(root, { ci: false, args: [root] }).status).toBe(0);
  });

  it('does not skip a copy of the pattern list in a subdirectory', () => {
    const root = fixture();
    put(root, LIST_NAME, `${PATTERN_LINE}\n`);
    put(root, `sub/deep/${LIST_NAME}`, `${PATTERN_LINE}\n`);
    const result = scan(root, { ci: false });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`sub/deep/${LIST_NAME}:1`);
    expect(result.out.includes(`${root}/${LIST_NAME}:`)).toBe(false);
  });

  it('fails when the pattern list is tracked by git', () => {
    const root = fixture();
    git(root, 'init', '-q');
    put(root, LIST_NAME, `${PATTERN_LINE}\n`);
    expect(scan(root, { ci: false }).status).toBe(0);
    git(root, 'add', '-f', LIST_NAME);
    const result = scan(root, { ci: false });
    expect(result.status).toBe(1);
    expect(result.out).toContain('is tracked by git');
    expect(result.out.includes(LITERAL)).toBe(false);
  });

  it('still reports ordinary hits with the pattern list loaded from the env', () => {
    const root = fixture();
    put(root, 'notes.md', `${LITERAL}\n`);
    expect(scan(root, { ci: false, patterns: PATTERN_LINE }).status).toBe(1);
  });
});

describe('client leak scan workflows keep the pattern list away from pull request code', () => {
  const publisher = read('.github/workflows/check-client-leaks-publisher.yml');
  const leaks = read('.github/workflows/check-client-leaks.yml');

  it('gives the secret to push runs only in the base-loaded workflow', () => {
    expect(leaks).toContain(
      [
        'CLIENT_LEAK_PATTERNS: $',
        "{{ github.event_name == 'push' && secrets.CLIENT_LEAK_PATTERNS || '' }}",
      ].join(''),
    );
    expect(leaks.split('secrets.').length - 1).toBe(1);
    expect(leaks.includes('pull_request_target')).toBe(false);
  });

  it('scans pushes only, so pull requests are graded by the publisher alone', () => {
    const trigger = leaks.slice(leaks.indexOf('\non:\n'), leaks.indexOf('\npermissions:'));
    expect(trigger).toContain('  push:\n    branches: [test, main]');
    expect(trigger.includes('pull_request')).toBe(false);
  });

  it('only the leak scan workflows name the pattern secret', () => {
    const dir = path.join(repoRoot, '.github/workflows');
    const users = readdirSync(dir)
      .filter((file) => /\.ya?ml$/.test(file))
      .filter((file) => readFileSync(path.join(dir, file), 'utf8').includes('CLIENT_LEAK_PATTERNS'))
      .sort();
    expect(users).toEqual([
      'check-client-leaks-publisher.yml',
      'check-client-leaks.yml',
      'issue-leak-scan.yml',
    ]);
  });

  it('runs the base scanner over the head as data and discards its output', () => {
    expect(publisher).toContain('sparse-checkout: |\n            scripts/check-client-leaks.sh');
    expect(publisher).toContain('scripts/ci/publish-check.mjs');
    expect(publisher).toContain(
      'bash scripts/check-client-leaks.sh "$RUNNER_TEMP/scan-tree" >/dev/null 2>&1 || rc=$?',
    );
    expect(publisher).toContain('rm -rf "$tree/.git"');
    expect(publisher.includes('pnpm install')).toBe(false);
    expect(publisher.includes('npm ')).toBe(false);
    expect(publisher.includes('node "$RUNNER_TEMP')).toBe(false);
    expect(publisher.includes('bash "$RUNNER_TEMP')).toBe(false);
    expect(publisher.split('secrets.CLIENT_LEAK_PATTERNS').length - 1).toBe(1);
    const scanStep = publisher.slice(publisher.indexOf('- name: Scan the head'));
    expect(scanStep.indexOf('secrets.CLIENT_LEAK_PATTERNS')).toBeLessThan(
      scanStep.indexOf('- name: Close check run as the App'),
    );
  });

  it('fails fork pull requests without scanning', () => {
    const tree = publisher.slice(publisher.indexOf('- name: Fetch the pull request head as data'));
    expect(tree).toContain('if [ "$HEAD_REPO" != "$REPO" ]; then');
    expect(tree.indexOf('exit 1')).toBeLessThan(tree.indexOf('git init'));
  });

  it('gives GITHUB_TOKEN read permissions only; the App token writes the check', () => {
    expect(publisher).toContain('\npermissions:\n  contents: read\n');
    expect(publisher.includes('statuses: write')).toBe(false);
    expect(publisher.match(/^\s*(?!permission-)[a-z-]+: write$/gm)).toBeNull();
    expect(publisher).toContain('permission-checks: write');
  });
});
