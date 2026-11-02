/** Recoverable publication for the manager's cooperating writers in an owned project. */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { GeneratedFile } from '../content/generators/types.js';
import { atomicWriteSync, withLock } from '../workboard/file-lock.js';
import { assertManagedDestination } from './paths.js';
import type { DeliveryIntent } from './schema.js';

const held = new Set<string>();
/** Synchronous nesting shares the same existing kernel lock; no async work may escape it. */
export function withManagerLock<T>(projectRoot: string, action: () => T): T {
  const root = resolve(projectRoot);
  if (held.has(root)) return action();
  assertManagedDestination(root, '.revealui');
  mkdirSync(join(root, '.revealui'), { recursive: true });
  return withLock(join(root, '.revealui/materialize.lock'), () => {
    held.add(root);
    try {
      return action();
    } finally {
      held.delete(root);
    }
  });
}

function hash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
function currentHash(root: string, path: string): string | null {
  assertManagedDestination(root, path);
  try {
    const info = lstatSync(join(root, path));
    if (!info.isFile()) throw new Error(`Managed publication requires a file: ${path}`);
    return hash(readFileSync(join(root, path)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Preflight is read-only. Intent is durable before effects; completion follows byte verification. */
export function prepareManagedPublication(
  root: string,
  files: GeneratedFile[],
  owned: Record<string, string>,
  pending: DeliveryIntent | undefined,
  sourceBinding: string,
  save: (files: Record<string, string>, pending?: DeliveryIntent) => void,
  merges: Record<string, string | null> = {},
): (beforeFiles?: () => void) => void {
  const wanted = Object.fromEntries(files.map((file) => [file.relativePath, hash(file.content)]));
  if (Object.keys(wanted).length !== files.length)
    throw new Error('Duplicate managed publication destination');
  const planSha256 = hash(
    JSON.stringify([sourceBinding, Object.entries(wanted).sort(([a], [b]) => a.localeCompare(b))]),
  );
  if (pending && pending.planSha256 !== planSha256)
    throw new Error('Pending manager publication conflicts with requested plan');
  const previous: Record<string, string | null> = {};
  for (const file of files) {
    const path = file.relativePath;
    const actual = currentHash(root, path);
    const merge = merges[path];
    const before = pending
      ? pending.previous[path]
      : path in merges
        ? merge === null
          ? null
          : typeof merge === 'string'
            ? hash(merge)
            : undefined
        : (owned[path] ?? null);
    if (before === undefined || (actual !== before && !(pending && actual === wanted[path]))) {
      throw new Error(`Native content ownership conflict: ${path}; owner content was left intact`);
    }
    // A fresh unowned file cannot be adopted, even if its bytes match the desired output.
    if (!pending && before === null && actual !== null)
      throw new Error(`Unowned manager file: ${path}`);
    previous[path] = before;
  }
  const intent: DeliveryIntent = { planSha256, previous };
  const next = { ...owned, ...wanted }; // Retirement is reported; disposal needs its separate owner.
  return (beforeFiles) => {
    save(next, intent);
    beforeFiles?.();
    for (const file of files) {
      const actual = currentHash(root, file.relativePath);
      if (actual !== previous[file.relativePath] && actual !== wanted[file.relativePath]) {
        throw new Error(`Managed publication changed during delivery: ${file.relativePath}`);
      }
      if (actual === wanted[file.relativePath]) continue;
      const absolute = join(root, file.relativePath);
      mkdirSync(dirname(absolute), { recursive: true });
      assertManagedDestination(root, file.relativePath);
      atomicWriteSync(absolute, file.content);
    }
    for (const [path, expected] of Object.entries(wanted)) {
      if (currentHash(root, path) !== expected)
        throw new Error(`Managed publication incomplete: ${path}`);
    }
    save(next);
  };
}
