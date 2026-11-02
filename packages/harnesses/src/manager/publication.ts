/** Recoverable publication for the manager's cooperating writers in an owned project. */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { GeneratedFile } from '../content/generators/types.js';
import { atomicWriteSync, withLock } from '../workboard/file-lock.js';
import {
  assertManagedDestination,
  assertNoForeignNativeOwnership,
  managerRootIdentity,
  readManagerTextFile,
} from './paths.js';
import { type DeliveryIntent, TransitionProvenanceSchema } from './schema.js';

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
    return hash(readManagerTextFile(join(root, path)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The same desired-output binding is used by ordinary delivery and reviewed transitions. */
export function publicationPlanSha256(sourceBinding: string, files: GeneratedFile[]): string {
  return hash(
    JSON.stringify([
      sourceBinding,
      files
        .map((file): [string, string] => [file.relativePath, hash(file.content)])
        .sort(([a], [b]) => a.localeCompare(b)),
    ]),
  );
}

/** Internal admission from the manager's complete, independently supplied review digest. */
export interface PublicationAdmission {
  publicationSha256: string;
  previous: Record<string, string | null>;
  transition: NonNullable<DeliveryIntent['transition']>;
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
  review?: { sourceSha256: string; admission?: PublicationAdmission },
): (beforeFiles?: () => void) => void {
  const wanted = Object.fromEntries(files.map((file) => [file.relativePath, hash(file.content)]));
  if (Object.keys(wanted).length !== files.length)
    throw new Error('Duplicate managed publication destination');
  const planSha256 = publicationPlanSha256(sourceBinding, files);
  if (pending && pending.planSha256 !== planSha256)
    throw new Error('Pending manager publication conflicts with requested plan');
  const admission = review?.admission;
  if (admission && pending) throw new Error('A pending publication cannot accept a new transition');
  const transition = admission?.transition ?? pending?.transition;
  const assertTransitionBoundary = () => {
    if (!transition) return;
    assertNoForeignNativeOwnership(root);
    TransitionProvenanceSchema.parse(transition);
    if (
      transition.projectRoot !== resolve(root) ||
      JSON.stringify(transition.rootIdentity) !== JSON.stringify(managerRootIdentity(root)) ||
      transition.sourceSha256 !== review?.sourceSha256
    )
      throw new Error('Reviewed transition project or source changed');
    if (admission && currentHash(root, '.revealui/manager.json') !== transition.managerBeforeSha256)
      throw new Error('Reviewed manager configuration changed before publication');
  };
  assertTransitionBoundary();
  if (admission) {
    if (
      admission.publicationSha256 !== planSha256 ||
      Object.keys(merges).length > 0 ||
      JSON.stringify(Object.keys(admission.previous).sort()) !==
        JSON.stringify(Object.keys(wanted).sort())
    )
      throw new Error('Reviewed transition does not cover the complete publication');
    for (const [path, before] of Object.entries(admission.previous)) {
      if (Object.hasOwn(owned, path) && before !== owned[path])
        throw new Error(`Reviewed transition cannot override an owned edit: ${path}`);
    }
  }
  const previous: Record<string, string | null> = {};
  for (const file of files) {
    const path = file.relativePath;
    const actual = currentHash(root, path);
    const merge = merges[path];
    const before = pending
      ? pending.previous[path]
      : admission
        ? admission.previous[path]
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
    // Ordinary materialization never infers ownership from equal bytes.
    if (!pending && before === null && actual !== null)
      throw new Error(`Unowned manager file: ${path}`);
    previous[path] = before;
  }
  const intent: DeliveryIntent = { planSha256, previous, ...(transition ? { transition } : {}) };
  const next = { ...owned, ...wanted }; // Retirement is reported; disposal needs its separate owner.
  return (beforeFiles) => {
    assertTransitionBoundary();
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
