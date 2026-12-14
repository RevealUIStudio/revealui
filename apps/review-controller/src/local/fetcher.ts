import { createHash } from 'node:crypto';
import type { GitHubAppClient, GitTreeEntry } from '../github-app.js';
import { GitHubAppError } from '../github-app.js';
import {
  MAX_REVIEW_BLOB_BYTES,
  MAX_REVIEW_CONTENT_BYTES,
  MAX_REVIEW_FILES,
} from '../review-limits.js';
import { type ReviewerMode, readReviewerMode } from '../review-model.js';
import { committedReviewerModeInTree } from '../reviewer-mode-lock.js';
import { buildChangedFileManifest } from '../snapshot.js';
import {
  LAPTOP_MANIFEST_VERSION,
  type LaptopManifestBlob,
  type LaptopManifestFile,
  type LaptopReviewManifest,
  sha256Hex,
} from './manifest.js';
import {
  type PrecheckFile,
  type PrecheckSide,
  parseSecurityPathMarkers,
  runPrechecks,
} from './prechecks.js';
import { writeLaptopReviewInput } from './spool.js';
import { isObjectIdShape, stripWhiteSpace } from './text-shape.js';

export const LAPTOP_REVIEW_REPOSITORY = 'RevealUIStudio/revealui';
export const LAPTOP_REVIEW_BASE_REF = 'test';
/** Read from the base commit only, never from the pull request head. */
export const SECURITY_PATHS_FILE = 'scripts/validate/security-paths.shared.json';

/**
 * The only calls the fetcher may make. All are reads of one exact snapshot by
 * API. There is no clone, checkout, fetch of pull request refs, install, build
 * or run of pull request code, and no write of any kind.
 */
export type LaptopFetchClient = Pick<
  GitHubAppClient,
  'getPullRequest' | 'getCommitTree' | 'getTree' | 'listPullRequestFiles' | 'getBlob'
>;

export type LaptopSkipReason =
  | 'not_open'
  | 'draft'
  | 'fork_or_foreign_head'
  | 'foreign_base'
  | 'base_not_test'
  /** The committed reviewer mode at the base commit is not laptop (P2-1). */
  | 'mode_lock_not_laptop';

/** Text of one blob that was read and is valid UTF-8, keyed by the sha256 of its bytes. */
export interface LaptopContentBlob {
  sha256: string;
  text: string;
}

export type LaptopFetchResult =
  | { status: 'skipped'; pullRequest: number; reason: LaptopSkipReason }
  | { status: 'ready'; manifest: LaptopReviewManifest; content: LaptopContentBlob[] };

interface ReadBlob {
  bytes: Buffer;
  sha256: string;
  text?: string;
  binary: boolean;
}

/**
 * Read the exact snapshot of one pull request into test, run the deterministic
 * prechecks and build the manifest. Fork pull requests, drafts and any head
 * outside this repository are skipped before any tree or file read. A base
 * commit whose committed reviewer mode is not laptop is skipped before any
 * file content is read.
 */
export async function fetchLaptopReviewInput(
  client: LaptopFetchClient,
  input: { repositoryId: number; pullRequest: number },
): Promise<LaptopFetchResult> {
  const { repositoryId, pullRequest } = input;
  if (!Number.isSafeInteger(pullRequest) || pullRequest <= 0)
    throw new GitHubAppError('invalid_pull_request_number');
  const pr = await client.getPullRequest(pullRequest);
  const head = record(pr.head);
  const base = record(pr.base);
  const headRepo = optionalRecord(head.repo);
  const baseRepo = optionalRecord(base.repo);
  const skip = (reason: LaptopSkipReason): LaptopFetchResult => ({
    status: 'skipped',
    pullRequest,
    reason,
  });
  if (typeof pr.state !== 'string' || typeof pr.draft !== 'boolean')
    throw new GitHubAppError('invalid_pull_request_state');
  if (pr.state !== 'open') return skip('not_open');
  if (pr.draft) return skip('draft');
  if (
    headRepo?.fork !== false ||
    headRepo.full_name !== LAPTOP_REVIEW_REPOSITORY ||
    headRepo.id !== repositoryId
  )
    return skip('fork_or_foreign_head');
  if (!baseRepo || baseRepo.full_name !== LAPTOP_REVIEW_REPOSITORY || baseRepo.id !== repositoryId)
    return skip('foreign_base');
  if (base.ref !== LAPTOP_REVIEW_BASE_REF) return skip('base_not_test');
  const headSha = objectId(head.sha);
  const baseSha = objectId(base.sha);

  const [headTreeSha, baseTreeSha, files] = await Promise.all([
    client.getCommitTree(headSha),
    client.getCommitTree(baseSha),
    client.listPullRequestFiles(pullRequest),
  ]);
  const [headTree, baseTree] = await Promise.all([
    client.getTree(headTreeSha),
    client.getTree(baseTreeSha),
  ]);
  // Mode exclusivity: the laptop reviews a head only when the base commit
  // itself names laptop, read before any file content.
  const committedMode = await committedReviewerModeInTree(baseTree, (entry) =>
    readVerifiedBlob(client, entry),
  );
  if (committedMode !== 'laptop') return skip('mode_lock_not_laptop');
  const changed = buildChangedFileManifest(files, baseTree, headTree);

  const markerEntry = baseTree.find((entry) => entry.path === SECURITY_PATHS_FILE);
  let markerBlob: ReadBlob | null = null;
  if (markerEntry && markerEntry.type === 'blob' && markerEntry.mode === '100644')
    markerBlob = await readVerifiedBlob(client, markerEntry);
  const markers = parseSecurityPathMarkers(markerBlob?.text);

  const fileLimitExceeded = changed.fileCount > MAX_REVIEW_FILES;
  let contentLimitExceeded = false;
  let totalBytes = 0;
  const blobs = new Map<string, ReadBlob>();
  const readSide = async (entry: GitTreeEntry | undefined): Promise<ReadBlob | null> => {
    if (!entry || fileLimitExceeded || contentLimitExceeded) return null;
    if (entry.type !== 'blob' || !['100644', '100755', '120000'].includes(entry.mode)) return null;
    if (typeof entry.size === 'number' && entry.size > MAX_REVIEW_BLOB_BYTES) return null;
    const known = blobs.get(entry.sha);
    if (known) return known;
    if (totalBytes + (entry.size ?? 0) > MAX_REVIEW_CONTENT_BYTES) {
      contentLimitExceeded = true;
      return null;
    }
    const blob = await readVerifiedBlob(client, entry);
    totalBytes += blob.bytes.length;
    if (totalBytes > MAX_REVIEW_CONTENT_BYTES) {
      contentLimitExceeded = true;
      return null;
    }
    blobs.set(entry.sha, blob);
    return blob;
  };

  const manifestFiles: LaptopManifestFile[] = [];
  const precheckFiles: PrecheckFile[] = [];
  for (const file of changed.files) {
    const baseEntry = file.base
      ? { path: file.previousPath ?? file.path, ...file.base }
      : undefined;
    const headEntry = file.head ? { path: file.path, ...file.head } : undefined;
    const baseBlob = await readSide(baseEntry as GitTreeEntry | undefined);
    const headBlob = await readSide(headEntry as GitTreeEntry | undefined);
    manifestFiles.push({
      path: file.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      ...(file.base ? { base: manifestBlob(file.base, baseBlob) } : {}),
      ...(file.head ? { head: manifestBlob(file.head, headBlob) } : {}),
    });
    precheckFiles.push({
      path: file.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      ...(file.base ? { base: precheckSide(file.base, baseBlob) } : {}),
      ...(file.head ? { head: precheckSide(file.head, headBlob) } : {}),
    });
  }
  const prechecks = runPrechecks({
    files: precheckFiles,
    markers,
    fileLimitExceeded,
    contentLimitExceeded,
  });
  const manifest: LaptopReviewManifest = {
    version: LAPTOP_MANIFEST_VERSION,
    repository: LAPTOP_REVIEW_REPOSITORY,
    repositoryId,
    pullRequest,
    baseRef: LAPTOP_REVIEW_BASE_REF,
    baseSha,
    baseTreeSha,
    headSha,
    headTreeSha,
    changedFileManifestSha256: changed.sha256,
    securityPathsSha256: markerBlob ? markerBlob.sha256 : null,
    files: manifestFiles,
    prechecks,
  };
  const content = new Map<string, LaptopContentBlob>();
  for (const blob of blobs.values()) {
    if (blob.text !== undefined) content.set(blob.sha256, { sha256: blob.sha256, text: blob.text });
  }
  return {
    status: 'ready',
    manifest,
    content: [...content.values()].sort((left, right) => left.sha256.localeCompare(right.sha256)),
  };
}

export type LaptopFetchRun =
  | { status: 'not_laptop_mode'; mode: ReviewerMode }
  | { status: 'skipped'; pullRequest: number; reason: LaptopSkipReason }
  | { status: 'written'; directory: string; manifestSha256: string; needsHuman: boolean };

/**
 * The laptop mode backend's first stage. It runs only when
 * REVEALFLEET_REVIEWER_MODE is laptop, checked before the client factory is
 * called, so any other mode reads no credential and makes no network call.
 */
export async function runLaptopFetch(input: {
  env: Readonly<Record<string, string | undefined>>;
  client: () => LaptopFetchClient;
  repositoryId: number;
  pullRequest: number;
  spoolRoot: string;
}): Promise<LaptopFetchRun> {
  const mode = readReviewerMode(input.env);
  if (mode !== 'laptop') return { status: 'not_laptop_mode', mode };
  const result = await fetchLaptopReviewInput(input.client(), {
    repositoryId: input.repositoryId,
    pullRequest: input.pullRequest,
  });
  if (result.status === 'skipped') return result;
  const written = await writeLaptopReviewInput(input.spoolRoot, result);
  return { status: 'written', ...written, needsHuman: result.manifest.prechecks.needsHuman };
}

/** Fetch one blob and prove its bytes match the Git object id from the tree. */
export async function readVerifiedBlob(
  client: Pick<GitHubAppClient, 'getBlob'>,
  entry: Pick<GitTreeEntry, 'sha' | 'size'>,
): Promise<ReadBlob> {
  const blob = await client.getBlob(entry.sha);
  if (!Number.isSafeInteger(blob.size) || blob.size < 0 || blob.size > MAX_REVIEW_BLOB_BYTES)
    throw new GitHubAppError('review_blob_limit');
  const encoded = stripWhiteSpace(blob.content);
  if (encoded.length % 4 !== 0) throw new GitHubAppError('invalid_review_blob_encoding');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded)
    throw new GitHubAppError('invalid_review_blob_encoding');
  if (bytes.length !== blob.size) throw new GitHubAppError('review_blob_size_mismatch');
  if (typeof entry.size === 'number' && entry.size !== bytes.length)
    throw new GitHubAppError('review_blob_size_mismatch');
  const objectHash = createHash(entry.sha.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${bytes.length}\0`, 'utf8')
    .update(bytes)
    .digest('hex');
  if (objectHash !== entry.sha) throw new GitHubAppError('review_blob_hash_mismatch');
  let text: string | undefined;
  if (!bytes.includes(0)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      text = undefined;
    }
  }
  return {
    bytes,
    sha256: sha256Hex(bytes),
    ...(text === undefined ? {} : { text }),
    binary: text === undefined,
  };
}

function manifestBlob(
  entry: Pick<GitTreeEntry, 'mode' | 'type' | 'sha' | 'size'>,
  blob: ReadBlob | null,
): LaptopManifestBlob {
  return {
    mode: entry.mode,
    type: entry.type,
    gitSha: entry.sha,
    size: blob ? blob.bytes.length : typeof entry.size === 'number' ? entry.size : null,
    sha256: blob ? blob.sha256 : null,
    binary: blob ? blob.binary : null,
  };
}

function precheckSide(
  entry: Pick<GitTreeEntry, 'mode' | 'type' | 'size'>,
  blob: ReadBlob | null,
): PrecheckSide {
  return {
    mode: entry.mode,
    type: entry.type,
    ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
    ...(blob?.text !== undefined ? { text: blob.text } : {}),
    ...(blob ? { binary: blob.binary } : {}),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new GitHubAppError('invalid_pull_request_ref');
  return value as Record<string, unknown>;
}

function optionalRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function objectId(value: unknown): string {
  if (!isObjectIdShape(value)) throw new GitHubAppError('invalid_pull_request_sha');
  return value;
}
