/**
 * Temp-artifact lifecycle registry (RevealUI control layer, GAP-295).
 *
 * Store: ~/.local/share/revealui/tmp-scripts/manifest.json
 */

export { runTmpscriptCli } from './cli.js';
export {
  controlManifestPath,
  controlTmpscriptDir,
  revealuiDataDir,
} from './paths.js';
export {
  ageDays,
  confirmTmpscript,
  findEntry,
  formatCheckLines,
  pendingEntries,
  registerTmpscript,
  sweepTmpscript,
} from './registry.js';
export { loadManifest, saveManifest, updateManifest } from './store.js';
export type {
  ConfirmTmpscriptOptions,
  RegisterTmpscriptInput,
  SweepTmpscriptResult,
  TmpscriptEntry,
  TmpscriptManifest,
  TmpscriptStatus,
  TmpscriptStoreOptions,
} from './types.js';
