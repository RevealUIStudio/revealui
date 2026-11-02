import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { controlManifestPath } from './paths.js';
import { loadManifest, updateManifest } from './store.js';
import type {
  ConfirmTmpscriptOptions,
  RegisterTmpscriptInput,
  SweepTmpscriptResult,
  TmpscriptEntry,
  TmpscriptManifest,
  TmpscriptStoreOptions,
} from './types.js';

export function ageDays(iso: string): number {
  return (Date.now() - Date.parse(iso)) / 86400000;
}

export function findEntry(manifest: TmpscriptManifest, key: string): TmpscriptEntry | undefined {
  const resolved = resolve(key);
  return manifest.entries.find(
    (entry) => entry.id === key || entry.path === key || entry.path === resolved,
  );
}

export function pendingEntries(manifest?: TmpscriptManifest): TmpscriptEntry[] {
  return (manifest ?? loadManifest()).entries.filter((entry) => entry.status === 'pending');
}

/** This is an observation, never custody or permission to remove a pathname. */
function observePath(path: string): 'occupied' | 'absent' | 'unavailable' {
  if (!isAbsolute(path)) return 'unavailable';
  try {
    const parent = dirname(path);
    if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== resolve(parent))
      return 'unavailable';
    try {
      lstatSync(path);
      return 'occupied';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unavailable';
    }
  } catch {
    return 'unavailable';
  }
}

export function registerTmpscript(
  input: RegisterTmpscriptInput,
  options?: TmpscriptStoreOptions,
): TmpscriptEntry {
  const path = resolve(input.path);
  if (observePath(path) !== 'occupied') throw new Error(`tmpscript: path unavailable: ${path}`);
  return updateManifest((manifest) => {
    if (findEntry(manifest, path)) throw new Error(`tmpscript: already registered: ${path}`);
    const id = input.id?.trim() || `${basename(path)}-${Date.now().toString(36)}`;
    if (findEntry(manifest, id)) throw new Error(`tmpscript: id already exists: ${id}`);
    const entry: TmpscriptEntry = {
      id,
      path,
      purpose: input.purpose?.trim() || '(no purpose given)',
      validate: input.validate?.trim() || null,
      session: String(process.ppid || 0),
      created: new Date().toISOString(),
      status: 'pending',
      confirmed: null,
    };
    manifest.entries.push(entry);
    return entry;
  }, options);
}

function recordAbsence(entry: TmpscriptEntry): void {
  const observedAbsentAt = new Date().toISOString();
  entry.status = 'confirmed';
  entry.confirmed = observedAbsentAt;
  entry.absenceReceipt = { observedAbsentAt, deletionPerformed: false, validationPerformed: false };
}

/** Close metadata after observed absence. External paths never grant deletion or execution rights. */
export function confirmTmpscript(key: string, options?: ConfirmTmpscriptOptions): TmpscriptEntry {
  return updateManifest((manifest) => {
    const entry = findEntry(manifest, key);
    if (!entry) throw new Error(`tmpscript: no entry for: ${key}`);
    if (observePath(entry.path) !== 'absent') {
      throw new Error(`tmpscript: artifact custody unavailable; retained ${entry.id}`);
    }
    recordAbsence(entry);
    return entry;
  }, options);
}

/** Observe recorded paths; retain evidence and every occupied or uncertain path. */
export function sweepTmpscript(options?: ConfirmTmpscriptOptions): SweepTmpscriptResult {
  return updateManifest((manifest) => {
    let closedEntries = 0;
    const retained: string[] = [];
    for (const entry of manifest.entries) {
      if (observePath(entry.path) !== 'absent') {
        retained.push(entry.id);
        continue;
      }
      if (entry.status === 'pending') {
        recordAbsence(entry);
        closedEntries += 1;
      }
    }
    return {
      removedFiles: 0,
      prunedEntries: 0,
      remaining: manifest.entries.length,
      closedEntries,
      retainedEntries: retained.length,
      retained,
    };
  }, options);
}

/** Read-only session-boundary observations never assert cleanup. */
export function formatCheckLines(manifest?: TmpscriptManifest): string[] {
  const pending = pendingEntries(manifest);
  if (pending.length === 0) return [];
  const lines = [`[tmpscript] ${pending.length} recorded temp path(s) remain pending:`];
  for (const entry of pending) {
    const observed = observePath(entry.path);
    lines.push(
      `  ${entry.id} — ${entry.purpose} — ${ageDays(entry.created).toFixed(1)}d old — ${observed}`,
    );
    if (observed === 'absent')
      lines.push(`    → revealui-harnesses tmpscript confirm ${entry.id} (record absence only)`);
    else lines.push('    artifact custody unavailable; path and evidence retained');
  }
  lines.push(`[tmpscript] store: ${manifest?.store ?? controlManifestPath()}`);
  return lines;
}
