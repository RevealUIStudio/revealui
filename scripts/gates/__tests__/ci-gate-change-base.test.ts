import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const directories: string[] = [];
const execute = promisify(execFile);
const runner = fileURLToPath(new URL('./fixtures/change-base.ts', import.meta.url));

async function resolveChangeBase(directory: string): Promise<string> {
  // Invoke the real owner through its normal tsx loader, including the package
  // import graph used by pnpm gate; Vitest does not supply source-path aliases.
  const { stdout } = await execute(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), runner, directory],
    { timeout: 15000, maxBuffer: 65536 },
  );
  return stdout.trim();
}

beforeEach(() => {
  // An outer pre-push hook can export repository-local Git variables. Only this
  // synthetic test worker drops them; its fixtures must never address that repo.
  const localVariables = execFileSync('git', ['rev-parse', '--local-env-vars'], {
    encoding: 'utf8',
  });
  for (const name of localVariables.trim().split('\n')) vi.stubEnv(name, undefined);
  for (const name of Object.keys(process.env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'revealfleet-gate-base-'));
  directories.push(directory);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '--initial-branch=test', '--template=');
  git('config', 'user.name', 'Synthetic gate fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '.git/hooks');
  const commit = (name: string) => {
    writeFileSync(join(directory, name), `${name}\n`);
    git('add', '--', name);
    git('commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base.txt');
  git('update-ref', 'refs/remotes/origin/test', base);
  git('switch', '-c', 'feature');
  return { directory, git, commit, base };
}

describe('native Git comparison for publication gates', () => {
  it('checks every unpublished commit on a new branch, even when integration has advanced', async () => {
    const f = fixture();
    f.commit('earliest.ts');
    f.commit('middle.ts');
    f.commit('latest.ts');
    f.git('switch', 'test');
    const advanced = f.commit('integration.ts');
    f.git('update-ref', 'refs/remotes/origin/test', advanced);
    f.git('switch', 'feature');
    const base = await resolveChangeBase(f.directory);
    expect(base).toBe(f.base);
    expect(f.git('diff', '--name-only', base, 'HEAD').split('\n')).toEqual([
      'earliest.ts',
      'latest.ts',
      'middle.ts',
    ]);
  });

  it('pins the existing remote commit for all phases without narrowing when its ref moves', async () => {
    const f = fixture();
    const published = f.commit('published.ts');
    f.git('update-ref', 'refs/remotes/origin/feature', published);
    f.commit('first-unpublished.ts');
    const latest = f.commit('last-unpublished.ts');
    const base = await resolveChangeBase(f.directory);
    expect(base).toBe(published);
    f.git('update-ref', 'refs/remotes/origin/feature', latest);
    expect(f.git('diff', '--name-only', base, 'HEAD').split('\n')).toEqual([
      'first-unpublished.ts',
      'last-unpublished.ts',
    ]);
  });

  it('refuses a first publication when the integration ref is unavailable', async () => {
    const f = fixture();
    f.commit('unpublished.ts');
    f.git('update-ref', '-d', 'refs/remotes/origin/test');
    await expect(resolveChangeBase(f.directory)).rejects.toThrow('Git comparison base');
  });

  it('refuses unrelated integration history', async () => {
    const f = fixture();
    f.commit('unpublished.ts');
    const unrelated = f.git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated root');
    f.git('update-ref', 'refs/remotes/origin/test', unrelated);
    await expect(resolveChangeBase(f.directory)).rejects.toThrow('Git comparison base');
  });

  it('refuses a diverged existing remote branch instead of treating it as a first push', async () => {
    const f = fixture();
    f.commit('local.ts');
    f.git('switch', 'test');
    const remote = f.commit('remote.ts');
    f.git('update-ref', 'refs/remotes/origin/feature', remote);
    f.git('switch', 'feature');
    await expect(resolveChangeBase(f.directory)).rejects.toThrow('Git comparison base');
  });

  it('refuses detached HEAD rather than choosing a smaller range', async () => {
    const f = fixture();
    f.git('switch', '--detach');
    await expect(resolveChangeBase(f.directory)).rejects.toThrow('Git comparison base');
  });

  it('refuses multiple merge bases in criss-cross history', async () => {
    const f = fixture();
    const tree = f.git('rev-parse', 'HEAD^{tree}');
    const left = f.git('commit-tree', tree, '-p', f.base, '-m', 'left');
    const right = f.git('commit-tree', tree, '-p', f.base, '-m', 'right');
    const local = f.git('commit-tree', tree, '-p', left, '-p', right, '-m', 'local merge');
    const remote = f.git('commit-tree', tree, '-p', right, '-p', left, '-m', 'remote merge');
    f.git('update-ref', 'refs/heads/feature', local);
    f.git('update-ref', 'refs/remotes/origin/test', remote);
    expect(f.git('merge-base', '--all', 'HEAD', remote).split('\n')).toHaveLength(2);
    await expect(resolveChangeBase(f.directory)).rejects.toThrow('Git comparison base');
  });

  it('does not hide a corrupt remote ref behind the integration fallback', async () => {
    const f = fixture();
    mkdirSync(join(f.directory, '.git/refs/remotes/origin'), { recursive: true });
    writeFileSync(join(f.directory, '.git/refs/remotes/origin/feature'), 'not a commit\n');
    await expect(resolveChangeBase(f.directory)).rejects.toThrow('Git comparison base');
  });
});
