import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Same data root as harness daemon sock / hotfix store. */
export function revealuiDataDir(): string {
  return join(homedir(), '.local', 'share', 'revealui');
}

/** Canonical control-layer temp-artifact registry directory. */
export function controlTmpscriptDir(): string {
  return join(revealuiDataDir(), 'tmp-scripts');
}

export function controlManifestPath(): string {
  return join(controlTmpscriptDir(), 'manifest.json');
}

/** Validate existing ancestors without creating directories or consulting another store. */
export function assertControlTmpscriptParent(manifestPath: string): string {
  const dir = dirname(resolve(manifestPath));
  let existing = dir;
  while (true) {
    try {
      if (!lstatSync(existing).isDirectory() || realpathSync(existing) !== existing) {
        throw new Error('tmpscript: native parent is redirected or unavailable');
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
  return dir;
}

export function ensureControlTmpscriptDir(manifestPath = controlManifestPath()): void {
  const dir = assertControlTmpscriptParent(manifestPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Error('tmpscript: native parent changed');
}
