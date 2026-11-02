import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  acquireLock,
  atomicWriteSync,
  releaseLock,
  withLockAsync,
} from '../workboard/file-lock.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'revealui-lock-'));
  roots.push(root);
  return { root, path: join(root, 'state.lock') };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('retains the same lock inode after closing its acquisition handle', () => {
  const f = fixture();
  const handle = acquireLock(f.path);
  try {
    expect(typeof handle).toBe('object');
    expect(handle).not.toBeNull();
    const before = lstatSync(f.path);
    releaseLock(handle!);
    expect(lstatSync(f.path).ino).toBe(before.ino);
  } finally {
    if (typeof handle === 'object' && handle !== null) {
      expect(() => releaseLock(handle)).toThrow();
    }
  }
});

it('holds a kernel lock across utility exit and releases that exact descriptor', () => {
  const f = fixture();
  const handle = acquireLock(f.path);
  expect(handle).not.toBeNull();
  try {
    const contender = spawnSync('/usr/bin/flock', ['-n', f.path, '/bin/true']);
    expect(contender.status).toBe(1);
  } finally {
    releaseLock(handle!);
  }
  expect(spawnSync('/usr/bin/flock', ['-n', f.path, '/bin/true']).status).toBe(0);
});

it('does not reinterpret an old PID record as kernel lock ownership', () => {
  const f = fixture();
  writeFileSync(f.path, '99999999', { mode: 0o600 });
  expect(() => acquireLock(f.path, 50)).toThrow();
  expect(readFileSync(f.path, 'utf8')).toBe('99999999');
});

it('allows async contention to complete without blocking the current holder', async () => {
  const f = fixture();
  const order: string[] = [];
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const first = withLockAsync(f.path, async () => {
    order.push('first');
    entered();
    await pending;
    order.push('released');
  });
  await ready;
  const second = withLockAsync(
    f.path,
    async () => {
      order.push('second');
    },
    500,
  );
  setTimeout(finish, 20);
  await Promise.all([first, second]);
  expect(order).toEqual(['first', 'released', 'second']);
});

it('rejects atomic writes through a symlinked parent', () => {
  const f = fixture();
  const real = join(f.root, 'real');
  mkdirSync(real);
  symlinkSync(real, join(f.root, 'alias'), 'dir');
  expect(() => atomicWriteSync(join(f.root, 'alias', 'state.json'), 'new')).toThrow();
});

it('releases kernel ownership after the holder crashes', async () => {
  const f = fixture();
  const source = new URL('../workboard/file-lock.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    const { acquireLock } = await import(process.argv[1]);
    const handle = acquireLock(process.argv[2]);
    if (!handle) process.exit(2);
    process.send('locked');
    setInterval(() => {}, 1000);
  `,
      source,
      f.path,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  const exited = once(child, 'exit');
  try {
    await once(child, 'message', { signal: AbortSignal.timeout(3000) });
    expect(spawnSync('/usr/bin/flock', ['-n', f.path, '/bin/true']).status).toBe(1);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  expect(spawnSync('/usr/bin/flock', ['-n', f.path, '/bin/true']).status).toBe(0);
  const handle = acquireLock(f.path);
  expect(handle).not.toBeNull();
  releaseLock(handle!);
});

it('leaves the old complete target and private evidence after a pre-rename crash', () => {
  const f = fixture();
  const target = join(f.root, 'state.json');
  writeFileSync(target, 'old');
  const source = new URL('../workboard/file-lock.ts', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.fsyncSync = () => { process.kill(process.pid, 'SIGKILL'); };
    syncBuiltinESMExports();
    const { atomicWriteSync } = await import(process.argv[1]);
    atomicWriteSync(process.argv[2], 'new');
  `,
      source,
      target,
    ],
    { timeout: 3000 },
  );
  expect(child.signal).toBe('SIGKILL');
  expect(readFileSync(target, 'utf8')).toBe('old');
  const pending = readdirSync(f.root).filter((name) => name.startsWith('state.json.tmp.'));
  expect(pending).toHaveLength(1);
  expect(lstatSync(join(f.root, pending[0]!)).mode & 0o777).toBe(0o600);
});
