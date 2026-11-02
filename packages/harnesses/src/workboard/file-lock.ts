import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

const DEFAULT_TIMEOUT_MS = 2000;
const FLOCK = '/usr/bin/flock';
const LOCK_FORMAT = 'revealui-file-lock-v1\n';

export interface FileLockHandle {
  readonly path: string;
}
interface Parent {
  fd: number;
  path: string;
  dev: number;
  ino: number;
}
interface Acquisition {
  fd: number;
  path: string;
  parent: Parent;
}
const acquisitions = new WeakMap<FileLockHandle, Acquisition>();

function parentDirectory(filePath: string): Parent {
  const path = dirname(resolve(filePath));
  if (typeof process.getuid !== 'function' || realpathSync(path) !== path) {
    throw new Error('Native file locking requires an owned, regular directory');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) !== 0) {
      throw new Error('Native file locking requires an owned, non-writable-by-others directory');
    }
    return { fd, path, dev: info.dev, ino: info.ino };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function checkParent(parent: Parent): void {
  const info = lstatSync(parent.path);
  if (
    !info.isDirectory() ||
    info.dev !== parent.dev ||
    info.ino !== parent.ino ||
    realpathSync(parent.path) !== parent.path
  )
    throw new Error('File lock parent changed');
}

function openAcquisition(filePath: string): Acquisition {
  const path = resolve(filePath);
  const parent = parentDirectory(path);
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    return { fd, path, parent };
  } catch (error) {
    closeSync(parent.fd);
    throw error;
  }
}

function closeAcquisition(state: Acquisition): void {
  try {
    closeSync(state.fd);
  } finally {
    closeSync(state.parent.fd);
  }
}

function finishAcquisition(state: Acquisition): FileLockHandle {
  checkParent(state.parent);
  const info = fstatSync(state.fd);
  const named = lstatSync(state.path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    named.dev !== info.dev ||
    named.ino !== info.ino ||
    info.size > Buffer.byteLength(LOCK_FORMAT)
  )
    throw new Error('Invalid file lock custody');
  const content = readFileSync(state.fd, 'utf8');
  if (content === '') {
    writeFileSync(state.fd, LOCK_FORMAT, 'utf8');
    fsyncSync(state.fd);
    fsyncSync(state.parent.fd);
  } else if (content !== LOCK_FORMAT) {
    throw new Error('File lock format requires reviewed migration');
  }
  const handle = Object.freeze({ path: state.path });
  acquisitions.set(handle, state);
  return handle;
}

function lockArgs(timeoutMs: number): string[] {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 60_000) {
    throw new Error('Invalid file lock timeout');
  }
  return ['--exclusive', '--timeout', String(timeoutMs / 1000), '3'];
}

/** Retain the locked open-file description in this process after flock exits. */
export function acquireLock(
  lockPath: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): FileLockHandle | null {
  const args = lockArgs(timeoutMs);
  const state = openAcquisition(lockPath);
  let transferred = false;
  try {
    const child = spawnSync(FLOCK, args, {
      stdio: ['ignore', 'ignore', 'ignore', state.fd],
      timeout: timeoutMs + 1000,
      killSignal: 'SIGKILL',
    });
    if (child.error || child.signal || (child.status !== 0 && child.status !== 1)) {
      throw new Error('Native file lock helper unavailable or failed');
    }
    if (child.status === 1) return null;
    const handle = finishAcquisition(state);
    transferred = true;
    return handle;
  } finally {
    if (!transferred) closeAcquisition(state);
  }
}

async function acquireLockAsync(
  lockPath: string,
  timeoutMs: number,
): Promise<FileLockHandle | null> {
  const args = lockArgs(timeoutMs);
  const state = openAcquisition(lockPath);
  let transferred = false;
  try {
    const status = await new Promise<number | null>((resolveStatus, reject) => {
      const child = spawn(FLOCK, args, { stdio: ['ignore', 'ignore', 'ignore', state.fd] });
      let failed = false;
      const timer = setTimeout(() => {
        failed = true;
        child.kill('SIGKILL');
      }, timeoutMs + 1000);
      child.once('error', () => {
        failed = true;
      });
      // Reap the owned helper before the parent closes its inherited descriptor.
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (failed || signal || (code !== 0 && code !== 1))
          reject(new Error('Native file lock helper unavailable or failed'));
        else resolveStatus(code);
      });
    });
    if (status === 1) return null;
    const handle = finishAcquisition(state);
    transferred = true;
    return handle;
  } finally {
    if (!transferred) closeAcquisition(state);
  }
}

/** Close exactly this acquisition; never unlink a shared lock inode. */
export function releaseLock(handle: FileLockHandle): void {
  const state = acquisitions.get(handle);
  if (!state) throw new Error('Unknown or released file lock handle');
  acquisitions.delete(handle);
  closeAcquisition(state);
}

export function withLock<T>(lockPath: string, fn: () => T, timeoutMs = DEFAULT_TIMEOUT_MS): T {
  const handle = acquireLock(lockPath, timeoutMs);
  if (!handle) throw new Error(`Failed to acquire lock: ${lockPath}`);
  try {
    return fn();
  } finally {
    releaseLock(handle);
  }
}

export async function withLockAsync<T>(
  lockPath: string,
  fn: () => Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const handle = await acquireLockAsync(lockPath, timeoutMs);
  if (!handle) throw new Error(`Failed to acquire lock: ${lockPath}`);
  try {
    return await fn();
  } finally {
    releaseLock(handle);
  }
}

/** Durable replacement for cooperating writers under the owning file lock. */
export function atomicWriteSync(filePath: string, content: string): void {
  const target = resolve(filePath);
  const parent = parentDirectory(target);
  const temporary = `${target}.tmp.${randomUUID()}`;
  let fd: number | undefined;
  let identity: { dev: number; ino: number } | undefined;
  const failures: unknown[] = [];
  try {
    checkParent(parent);
    fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    const info = fstatSync(fd);
    identity = { dev: info.dev, ino: info.ino };
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    const owned = fd;
    fd = undefined;
    closeSync(owned);
    checkParent(parent);
    try {
      const current = lstatSync(target);
      if (!current.isFile() || current.uid !== process.getuid?.() || current.nlink !== 1) {
        throw new Error('Invalid atomic-write target custody');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    renameSync(temporary, target);
    fsyncSync(parent.fd);
  } catch (error) {
    failures.push(error);
  }
  if (fd !== undefined) {
    try {
      closeSync(fd);
    } catch (error) {
      failures.push(error);
    }
  }
  if (identity) {
    try {
      const info = lstatSync(temporary);
      if (info.dev !== identity.dev || info.ino !== identity.ino)
        throw new Error('Atomic-write temporary custody changed');
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error);
    }
  }
  try {
    closeSync(parent.fd);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'Atomic-write publication or cleanup failed');
}

export function lockPathFor(workboardPath: string): string {
  return workboardPath.endsWith('.md') ? `${workboardPath.slice(0, -3)}.lock` : workboardPath;
}
