import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { GitHubAppError } from '../github-app.js';
import {
  encodeLaptopManifest,
  type LaptopReviewManifest,
  sha256Hex,
  verifyLaptopManifest,
} from './manifest.js';
import { isObjectIdShape, isPositiveDecimal, isSha256Hex, isWordCode } from './text-shape.js';

export const MANIFEST_FILE = 'manifest.json';
export const MANIFEST_HASH_FILE = 'manifest.sha256';
export const BLOB_DIR = 'blobs';

/** Owner and name characters: ASCII letters, digits, underscore and dot. */
function isSpoolNamePart(part: string): boolean {
  if (part.length === 0) return false;
  for (let index = 0; index < part.length; index++) {
    const code = part.charCodeAt(index);
    if (!isWordCode(code) && part[index] !== '.') return false;
  }
  return true;
}

/** owner-name-pullRequest-headSha, where no part may hold a hyphen. */
export function isSpoolEntryName(name: string): boolean {
  const parts = name.split('-');
  if (parts.length !== 4) return false;
  const [owner, repo, pullRequest, headSha] = parts as [string, string, string, string];
  return (
    isSpoolNamePart(owner) &&
    isSpoolNamePart(repo) &&
    isPositiveDecimal(pullRequest) &&
    isObjectIdShape(headSha)
  );
}

/** Spool entry name: repository, pull request number and full head sha. */
export function spoolEntryName(
  manifest: Pick<LaptopReviewManifest, 'repository' | 'pullRequest' | 'headSha'>,
): string {
  const name = `${manifest.repository.replace('/', '-')}-${manifest.pullRequest}-${manifest.headSha}`;
  if (!isSpoolEntryName(name)) throw new GitHubAppError('invalid_spool_entry_name');
  return name;
}

/**
 * Write one review input directory: blob text files named only by their
 * sha256, then manifest.json, then manifest.sha256. It is built in a private
 * temporary directory and renamed into place, so a reader never sees a partial
 * entry. Pull request file names are never used as file system paths. An
 * existing entry for the same head is never overwritten.
 */
export async function writeLaptopReviewInput(
  spoolRoot: string,
  input: {
    manifest: LaptopReviewManifest;
    content: ReadonlyArray<{ sha256: string; text: string }>;
  },
): Promise<{ directory: string; manifestSha256: string }> {
  if (!isAbsolute(spoolRoot)) throw new GitHubAppError('invalid_spool_root');
  const directory = join(spoolRoot, spoolEntryName(input.manifest));
  if (await exists(directory)) throw new GitHubAppError('spool_entry_exists');
  const { bytes, sha256 } = encodeLaptopManifest(input.manifest);
  const staging = await mkdtemp(join(spoolRoot, '.incoming-'));
  try {
    await mkdir(join(staging, BLOB_DIR), { mode: 0o750 });
    for (const blob of input.content) {
      if (!isSha256Hex(blob.sha256) || sha256Hex(Buffer.from(blob.text, 'utf8')) !== blob.sha256)
        throw new GitHubAppError('spool_blob_hash_mismatch');
      await writeFile(join(staging, BLOB_DIR, blob.sha256), blob.text, { flag: 'wx', mode: 0o640 });
    }
    await writeFile(join(staging, MANIFEST_FILE), bytes, { flag: 'wx', mode: 0o640 });
    await writeFile(join(staging, MANIFEST_HASH_FILE), `${sha256}\n`, { flag: 'wx', mode: 0o640 });
    await chmod(join(staging, BLOB_DIR), 0o750);
    await chmod(staging, 0o750);
    if (await exists(directory)) throw new GitHubAppError('spool_entry_exists');
    await rename(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return { directory, manifestSha256: sha256 };
}

/**
 * Read a review input directory back. The manifest must match its hash file,
 * and every blob the manifest names must be present with matching bytes.
 */
export async function readLaptopReviewInput(
  directory: string,
  expectedRepository: string,
): Promise<{ manifest: LaptopReviewManifest; manifestSha256: string; blobs: Map<string, string> }> {
  const bytes = await readFile(join(directory, MANIFEST_FILE));
  const hashText = await readFile(join(directory, MANIFEST_HASH_FILE), 'utf8');
  const manifest = verifyLaptopManifest(bytes, hashText, expectedRepository);
  if (!directory.endsWith(spoolEntryName(manifest)))
    throw new GitHubAppError('spool_entry_mismatch');
  const blobs = new Map<string, string>();
  for (const file of manifest.files) {
    for (const side of [file.base, file.head]) {
      // Binary and unread blobs are listed in the manifest but never written as text.
      if (!side?.sha256 || side.binary !== false || blobs.has(side.sha256)) continue;
      if (!isSha256Hex(side.sha256)) throw new GitHubAppError('invalid_laptop_manifest');
      const text = await readFile(join(directory, BLOB_DIR, side.sha256));
      if (sha256Hex(text) !== side.sha256) throw new GitHubAppError('spool_blob_hash_mismatch');
      blobs.set(side.sha256, text.toString('utf8'));
    }
  }
  return { manifest, manifestSha256: hashText.trim(), blobs };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}
