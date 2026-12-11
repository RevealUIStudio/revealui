import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendPrivateFile,
  ensurePrivateDirectory,
  readPrivateFile,
  withExclusiveLock,
  writeFileAtomic,
} from './private-file.js';

describe('poster private state files', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-private-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates a 0700 directory and refuses a wider one, a symlink or a relative path', async () => {
    const dir = join(root, 'state');
    await ensurePrivateDirectory(dir);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    await ensurePrivateDirectory(dir);
    await chmod(dir, 0o755);
    await expect(ensurePrivateDirectory(dir)).rejects.toMatchObject({
      code: 'state_directory_not_private',
    });
    await symlink(root, join(root, 'link'));
    await expect(ensurePrivateDirectory(join(root, 'link'))).rejects.toMatchObject({
      code: 'state_directory_not_private',
    });
    await expect(ensurePrivateDirectory('state')).rejects.toMatchObject({
      code: 'invalid_state_path',
    });
  });

  it('allows group read on a directory only when asked to', async () => {
    const dir = join(root, 'ready');
    await ensurePrivateDirectory(dir, { mode: 0o750, forbiddenBits: 0o027 });
    await chmod(dir, 0o770);
    await expect(
      ensurePrivateDirectory(dir, { mode: 0o750, forbiddenBits: 0o027 }),
    ).rejects.toMatchObject({ code: 'state_directory_not_private' });
  });

  it('writes atomically with the given mode and leaves no temporary file', async () => {
    const path = join(root, 'state.json');
    await writeFileAtomic(path, Buffer.from('one'));
    await writeFileAtomic(path, Buffer.from('two'));
    expect(await readFile(path, 'utf8')).toBe('two');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(root)).sort()).toEqual(['state.json']);
    await expect(writeFileAtomic('relative', Buffer.from('x'))).rejects.toMatchObject({
      code: 'invalid_state_path',
    });
  });

  it('reads only private regular files and never follows a symlink', async () => {
    const path = join(root, 'f');
    expect(await readPrivateFile(path, 100)).toBeNull();
    await writeFile(path, 'data', { mode: 0o600 });
    expect((await readPrivateFile(path, 100))?.toString()).toBe('data');
    await expect(readPrivateFile(path, 2)).rejects.toMatchObject({
      code: 'state_file_not_private',
    });
    await chmod(path, 0o644);
    await expect(readPrivateFile(path, 100)).rejects.toMatchObject({
      code: 'state_file_not_private',
    });
    await chmod(path, 0o600);
    await symlink(path, join(root, 'link'));
    await expect(readPrivateFile(join(root, 'link'), 100)).rejects.toMatchObject({
      code: 'state_file_not_private',
    });
    await mkdir(join(root, 'dir'), { mode: 0o700 });
    await expect(readPrivateFile(join(root, 'dir'), 100)).rejects.toMatchObject({
      code: 'state_file_not_private',
    });
  });

  it('appends to a private file and refuses a symlink target', async () => {
    const path = join(root, 'log');
    await appendPrivateFile(path, Buffer.from('a\n'));
    await appendPrivateFile(path, Buffer.from('b\n'));
    expect(await readFile(path, 'utf8')).toBe('a\nb\n');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(join(root, 'other'), '', { mode: 0o600 });
    await symlink(join(root, 'other'), join(root, 'loglink'));
    await expect(appendPrivateFile(join(root, 'loglink'), Buffer.from('x'))).rejects.toMatchObject({
      code: 'state_file_not_private',
    });
    expect(await readFile(join(root, 'other'), 'utf8')).toBe('');
  });

  it('runs one holder at a time and releases the lock afterwards, even on error', async () => {
    const lock = join(root, 'poster.lock');
    let inner: unknown;
    await withExclusiveLock(lock, async () => {
      inner = await withExclusiveLock(lock, async () => 'second').catch((error) => error);
    });
    expect(inner).toMatchObject({ code: 'poster_state_locked' });
    await expect(
      withExclusiveLock(lock, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(withExclusiveLock(lock, async () => 'free')).resolves.toBe('free');
  });
});
