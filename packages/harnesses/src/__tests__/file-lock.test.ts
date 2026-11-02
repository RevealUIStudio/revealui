import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLock,
  atomicWriteSync,
  lockPathFor,
  releaseLock,
  withLock,
  withLockAsync,
} from '../workboard/file-lock.js';

let root: string;
let lockPath: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'revealui-file-lock-'));
  lockPath = join(root, 'state.lock');
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('descriptor ownership', () => {
  it('timeout does not release the original acquisition', () => {
    const handle = acquireLock(lockPath)!;
    try {
      expect(acquireLock(lockPath, 30)).toBeNull();
      expect(childProcess.spawnSync('/usr/bin/flock', ['-n', lockPath, '/bin/true']).status).toBe(
        1,
      );
    } finally {
      releaseLock(handle);
    }
    expect(withLock(lockPath, () => 42)).toBe(42);
  });

  it('rejects path-shaped handles without releasing the holder', () => {
    const handle = acquireLock(lockPath)!;
    try {
      expect(() => releaseLock({ path: lockPath })).toThrow('Unknown');
      expect(acquireLock(lockPath, 0)).toBeNull();
    } finally {
      releaseLock(handle);
    }
  });

  it('fails closed on helper errors and closes the failed acquisition', () => {
    const helper = vi.spyOn(childProcess, 'spawnSync').mockImplementationOnce(() => {
      throw new Error('helper failed');
    });
    syncBuiltinESMExports();
    expect(() => acquireLock(lockPath)).toThrow('helper failed');
    helper.mockRestore();
    syncBuiltinESMExports();
    expect(withLock(lockPath, () => 'recovered')).toBe('recovered');
  });

  it('rejects writable-by-others lock parents', () => {
    fs.chmodSync(root, 0o777);
    expect(() => acquireLock(lockPath)).toThrow('non-writable-by-others');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('rejects lock symlinks without changing their targets', () => {
    const target = join(root, 'evidence');
    fs.writeFileSync(target, 'preserve');
    fs.symlinkSync(target, lockPath);
    expect(() => acquireLock(lockPath)).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('preserve');
  });
});

describe('callback lifetime', () => {
  it('returns the result and releases after a synchronous throw', () => {
    expect(withLock(lockPath, () => 42)).toBe(42);
    expect(() =>
      withLock(lockPath, () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(withLock(lockPath, () => 'next')).toBe('next');
  });

  it('does not enter the callback on timeout', () => {
    const handle = acquireLock(lockPath)!;
    const callback = vi.fn();
    try {
      expect(() => withLock(lockPath, callback, 10)).toThrow('Failed to acquire');
    } finally {
      releaseLock(handle);
    }
    expect(callback).not.toHaveBeenCalled();
  });

  it('releases after an asynchronous rejection', async () => {
    await expect(
      withLockAsync(lockPath, async () => {
        throw new Error('async boom');
      }),
    ).rejects.toThrow('async boom');
    await expect(withLockAsync(lockPath, async () => 'next')).resolves.toBe('next');
  });
});

describe('durable atomic replacement', () => {
  it('replaces complete content with a private file and no leftover temporary', () => {
    const path = join(root, 'state.json');
    fs.writeFileSync(path, 'old');
    atomicWriteSync(path, 'new');
    expect(fs.readFileSync(path, 'utf8')).toBe('new');
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(root)).toEqual(['state.json']);
  });

  it('preserves the old target when the file flush fails before rename', () => {
    const path = join(root, 'state.json');
    fs.writeFileSync(path, 'old');
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw new Error('flush failed');
    });
    syncBuiltinESMExports();
    expect(() => atomicWriteSync(path, 'new')).toThrow('flush failed');
    expect(fs.readFileSync(path, 'utf8')).toBe('old');
    expect(fs.readdirSync(root)).toEqual(['state.json']);
  });

  it('reports an uncertain commit when the directory flush fails after rename', () => {
    const path = join(root, 'state.json');
    fs.writeFileSync(path, 'old');
    const flush = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync')
      .mockImplementationOnce(flush)
      .mockImplementationOnce(() => {
        throw new Error('directory flush failed');
      });
    syncBuiltinESMExports();
    expect(() => atomicWriteSync(path, 'new')).toThrow('directory flush failed');
    expect(fs.readFileSync(path, 'utf8')).toBe('new');
  });

  it('preserves foreign inode aliases', () => {
    const path = join(root, 'state.json');
    const evidence = join(root, 'evidence');
    fs.writeFileSync(evidence, 'preserve');
    fs.linkSync(evidence, path);
    expect(() => atomicWriteSync(path, 'new')).toThrow('target custody');
    expect(fs.readFileSync(evidence, 'utf8')).toBe('preserve');
  });
});

it('replaces only a trailing workboard extension', () => {
  expect(lockPathFor('/tmp/my.md.file.md')).toBe('/tmp/my.md.file.lock');
});
