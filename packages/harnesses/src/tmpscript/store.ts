import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWriteSync, withLock } from '../workboard/file-lock.js';
import {
  assertControlTmpscriptParent,
  controlManifestPath,
  ensureControlTmpscriptDir,
} from './paths.js';
import type { TmpscriptManifest, TmpscriptStoreOptions } from './types.js';

const TimestampSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const ManifestSchema = z
  .object({
    version: z.literal(1),
    store: z.string().optional(),
    entries: z.array(
      z
        .object({
          id: z.string().min(1),
          path: z.string().refine(isAbsolute),
          purpose: z.string(),
          validate: z.string().nullable(),
          session: z.string(),
          created: TimestampSchema,
          status: z.enum(['pending', 'confirmed']),
          confirmed: TimestampSchema.nullable(),
          sweptAsExpired: z.boolean().optional(),
          absenceReceipt: z
            .object({
              observedAbsentAt: TimestampSchema,
              deletionPerformed: z.literal(false),
              validationPerformed: z.literal(false),
            })
            .optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

interface Revision {
  path: string;
  digest: string | null;
}
const revisions = new WeakMap<TmpscriptManifest, Revision>();
const digest = (raw: string): string => createHash('sha256').update(raw).digest('hex');
const manifestPath = (options?: TmpscriptStoreOptions): string =>
  resolve(options?.controlPath ?? controlManifestPath());

/** Native reads never import, migrate, create directories or write. */
export function loadManifest(options?: TmpscriptStoreOptions): TmpscriptManifest {
  const path = manifestPath(options);
  let raw: string;
  try {
    assertControlTmpscriptParent(path);
    // A dangling link is unavailable state, not a missing registry.
    const info = lstatSync(path);
    if (!info.isFile()) throw new Error('Not a regular native manifest');
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const manifest: TmpscriptManifest = { version: 1, store: path, entries: [] };
      revisions.set(manifest, { path, digest: null });
      return manifest;
    }
    throw new Error(`tmpscript: native manifest unavailable: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`tmpscript: invalid native manifest: ${path}`);
  }
  const result = ManifestSchema.safeParse(parsed);
  if (!result.success) throw new Error(`tmpscript: invalid native manifest: ${path}`);
  const manifest = result.data;
  revisions.set(manifest, { path, digest: digest(raw) });
  return manifest;
}

function publish(manifest: TmpscriptManifest, path: string): void {
  const result = ManifestSchema.safeParse({ ...manifest, store: path });
  if (!result.success) throw new Error(`tmpscript: invalid native manifest: ${path}`);
  const raw = `${JSON.stringify(result.data, null, 2)}\n`;
  atomicWriteSync(path, raw);
  // A post-rename durability error must not advance the caller's revision.
  revisions.set(manifest, { path, digest: digest(raw) });
}

/** Save a loaded object only if no other writer changed its observed revision. */
export function saveManifest(manifest: TmpscriptManifest, options?: TmpscriptStoreOptions): void {
  const path = manifestPath(options);
  const observed = revisions.get(manifest);
  if (!observed || observed.path !== path)
    throw new Error('tmpscript: save requires a manifest loaded from this native store');
  ensureControlTmpscriptDir(path);
  withLock(`${path}.lock`, () => {
    const current = loadManifest({ controlPath: path });
    if (revisions.get(current)?.digest !== observed.digest)
      throw new Error('tmpscript: native manifest update conflict');
    publish(manifest, path);
  });
}

/** Serialize the entire synchronous metadata transaction for cooperating writers. */
export function updateManifest<T>(
  update: (manifest: TmpscriptManifest) => T,
  options?: TmpscriptStoreOptions,
): T {
  const path = manifestPath(options);
  ensureControlTmpscriptDir(path);
  return withLock(`${path}.lock`, () => {
    const manifest = loadManifest({ controlPath: path });
    const before = JSON.stringify(manifest);
    const result = update(manifest);
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      throw new Error('tmpscript: metadata transaction must be synchronous');
    }
    if (JSON.stringify(manifest) !== before) publish(manifest, path);
    return result;
  });
}
