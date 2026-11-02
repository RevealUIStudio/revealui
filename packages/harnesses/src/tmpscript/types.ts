/**
 * Temp-artifact lifecycle registry (RevealUI control layer).
 *
 * Path records preserve provenance. They confer no artifact custody, command
 * execution, deletion, or expiry authority.
 */

export type TmpscriptStatus = 'pending' | 'confirmed';

export interface TmpscriptEntry {
  id: string;
  path: string;
  purpose: string;
  validate: string | null;
  session: string;
  created: string;
  status: TmpscriptStatus;
  confirmed: string | null;
  /** Set when sweep auto-closed an expired pending entry. */
  sweptAsExpired?: boolean;
  absenceReceipt?: {
    observedAbsentAt: string;
    deletionPerformed: false;
    validationPerformed: false;
  };
}

export interface TmpscriptManifest {
  version: 1;
  /** Control-layer store path this manifest was last written to. */
  store?: string;
  entries: TmpscriptEntry[];
}

export interface RegisterTmpscriptInput {
  path: string;
  purpose?: string;
  validate?: string | null;
  id?: string;
}

export interface TmpscriptStoreOptions {
  controlPath?: string;
}

export type ConfirmTmpscriptOptions = TmpscriptStoreOptions;

export interface SweepTmpscriptResult {
  removedFiles: number;
  prunedEntries: number;
  remaining: number;
  closedEntries: number;
  retainedEntries: number;
  retained: string[];
}
