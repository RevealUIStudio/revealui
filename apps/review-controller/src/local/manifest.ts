import { createHash } from 'node:crypto';
import { GitHubAppError } from '../github-app.js';
import type { PrecheckResult } from './prechecks.js';
import { isObjectIdShape, isSha256Hex } from './text-shape.js';

export const LAPTOP_MANIFEST_VERSION = 1;

/** One side of a changed file. sha256 and size are null when the blob was not read. */
export interface LaptopManifestBlob {
  mode: string;
  type: string;
  /** Git object id from the SHA-bound tree. */
  gitSha: string;
  /** Byte size, from the verified blob or else the tree entry. */
  size: number | null;
  /** sha256 of the exact blob bytes, or null when the blob was not read. */
  sha256: string | null;
  /** True for a NUL byte or invalid UTF-8, false for text, null when not read. */
  binary: boolean | null;
}

export interface LaptopManifestFile {
  path: string;
  previousPath?: string;
  status: string;
  additions: number;
  deletions: number;
  base?: LaptopManifestBlob;
  head?: LaptopManifestBlob;
}

/**
 * What the laptop fetcher read for one exact pull request snapshot. A later
 * stage re-hashes it against manifest.sha256 and against its own fresh read
 * before it uses or posts anything.
 */
export interface LaptopReviewManifest {
  version: typeof LAPTOP_MANIFEST_VERSION;
  repository: string;
  repositoryId: number;
  pullRequest: number;
  baseRef: string;
  baseSha: string;
  baseTreeSha: string;
  headSha: string;
  headTreeSha: string;
  /** Hash of the changed file manifest the hosted reviewer binds reviews to. */
  changedFileManifestSha256: string;
  /** sha256 of the SECURITY_PATHS marker file at the base commit, or null if unreadable. */
  securityPathsSha256: string | null;
  files: LaptopManifestFile[];
  prechecks: PrecheckResult;
}

/** JSON with object keys sorted at every level. Refuses values JSON cannot keep exactly. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new GitHubAppError('invalid_laptop_manifest');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return `{${entries
      .map(([key, item]) => {
        if (item === undefined) throw new GitHubAppError('invalid_laptop_manifest');
        return `${JSON.stringify(key)}:${canonicalJson(item)}`;
      })
      .join(',')}}`;
  }
  throw new GitHubAppError('invalid_laptop_manifest');
}

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The exact manifest.json bytes and the manifest hash written next to them. */
export function encodeLaptopManifest(manifest: LaptopReviewManifest): {
  bytes: Buffer;
  sha256: string;
} {
  const bytes = Buffer.from(canonicalJson(manifest), 'utf8');
  return { bytes, sha256: sha256Hex(bytes) };
}

/**
 * Check manifest.json bytes against the manifest.sha256 text and parse them.
 * Any mismatch, non-canonical encoding or unexpected identity throws.
 */
export function verifyLaptopManifest(
  bytes: Uint8Array,
  hashText: string,
  expectedRepository: string,
): LaptopReviewManifest {
  const expected = hashText.endsWith('\n') ? hashText.slice(0, -1) : hashText;
  if (!isSha256Hex(expected)) throw new GitHubAppError('invalid_laptop_manifest_hash');
  if (sha256Hex(bytes) !== expected) throw new GitHubAppError('laptop_manifest_hash_mismatch');
  const text = Buffer.from(bytes).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GitHubAppError('invalid_laptop_manifest');
  }
  if (canonicalJson(parsed) !== text) throw new GitHubAppError('invalid_laptop_manifest');
  const manifest = parsed as LaptopReviewManifest;
  if (
    manifest.version !== LAPTOP_MANIFEST_VERSION ||
    manifest.repository !== expectedRepository ||
    !Number.isSafeInteger(manifest.pullRequest) ||
    manifest.pullRequest <= 0 ||
    !isObjectIdShape(manifest.headSha) ||
    !isObjectIdShape(manifest.baseSha) ||
    !Array.isArray(manifest.files) ||
    typeof manifest.prechecks?.needsHuman !== 'boolean' ||
    !Array.isArray(manifest.prechecks.hits) ||
    manifest.prechecks.needsHuman !== manifest.prechecks.hits.length > 0
  )
    throw new GitHubAppError('invalid_laptop_manifest');
  return manifest;
}
