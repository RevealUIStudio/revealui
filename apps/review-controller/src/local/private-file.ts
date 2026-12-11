import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { GitHubAppError } from '../github-app.js';

/**
 * Small file helpers for the poster's private state (plan section 5:
 * /var/lib/rvw-post, mode 0700, owned by the poster user). Every open uses
 * O_NOFOLLOW, so a symlink planted in the state tree is refused, never
 * followed. Whole-file writes go through a private temporary file, fsync and
 * a rename, so a reader sees the old file or the new one, never a partial
 * one. An exclusive lock file keeps two posters from running at once.
 */
export const STATE_DIRECTORY_MODE = 0o700;
export const STATE_FILE_MODE = 0o600;

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

/**
 * Create the directory (mode 0700 by default) if it is missing. An existing
 * path must be a real directory (not a symlink), owned by this user, with
 * none of the forbidden permission bits (by default no group or other bits),
 * or this throws state_directory_not_private.
 */
export async function ensurePrivateDirectory(
  path: string,
  options: { mode: number; forbiddenBits: number } = {
    mode: STATE_DIRECTORY_MODE,
    forbiddenBits: 0o077,
  },
): Promise<void> {
  if (!isAbsolute(path)) throw new GitHubAppError('invalid_state_path');
  try {
    await mkdir(path, { mode: options.mode });
  } catch (error) {
    if (errnoCode(error) !== 'EEXIST') throw error;
  }
  const stats = await lstat(path);
  const uid = currentUid();
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    (stats.mode & options.forbiddenBits) !== 0 ||
    (uid !== null && stats.uid !== uid)
  )
    throw new GitHubAppError('state_directory_not_private');
}

/**
 * Read a private regular file. Returns null when it does not exist. A
 * symlink, a non-regular file, a file with group or other bits, a file owned
 * by another user, or a file over maxBytes throws state_file_not_private.
 */
export async function readPrivateFile(path: string, maxBytes: number): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw new GitHubAppError('state_file_not_private');
  }
  try {
    const stats = await handle.stat();
    const uid = currentUid();
    if (
      !stats.isFile() ||
      (stats.mode & 0o077) !== 0 ||
      (uid !== null && stats.uid !== uid) ||
      stats.size > maxBytes
    )
      throw new GitHubAppError('state_file_not_private');
    const bytes = await handle.readFile();
    if (bytes.length > maxBytes) throw new GitHubAppError('state_file_not_private');
    return bytes;
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Replace a file atomically: private temporary file, fsync, rename, fsync the directory. */
export async function writeFileAtomic(
  path: string,
  bytes: Uint8Array,
  mode: number = STATE_FILE_MODE,
): Promise<void> {
  if (!isAbsolute(path)) throw new GitHubAppError('invalid_state_path');
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.tmp-${randomBytes(8).toString('hex')}`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    try {
      await handle.writeFile(bytes);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await syncDirectory(directory);
}

/** Append bytes to a private regular file (created 0600 if missing), then fsync. */
export async function appendPrivateFile(path: string, bytes: Uint8Array): Promise<void> {
  if (!isAbsolute(path)) throw new GitHubAppError('invalid_state_path');
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      STATE_FILE_MODE,
    );
  } catch {
    throw new GitHubAppError('state_file_not_private');
  }
  try {
    const stats = await handle.stat();
    const uid = currentUid();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0 || (uid !== null && stats.uid !== uid))
      throw new GitHubAppError('state_file_not_private');
    await handle.write(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Run fn while holding an exclusive lock file. If the lock exists (another
 * poster is running, or one crashed) this throws poster_state_locked and
 * runs nothing: a stale lock needs the owner to look, never a silent retry.
 */
export async function withExclusiveLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  if (!isAbsolute(path)) throw new GitHubAppError('invalid_state_path');
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      STATE_FILE_MODE,
    );
  } catch (error) {
    if (errnoCode(error) === 'EEXIST') throw new GitHubAppError('poster_state_locked');
    throw error;
  }
  try {
    try {
      await handle.writeFile(`${process.pid}\n`);
    } finally {
      await handle.close();
    }
    return await fn();
  } finally {
    await rm(path, { force: true });
  }
}
