import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  classifySecurityPathsAtApiLimit,
  SECURITY_SNAPSHOT_CLASSIFIER_VERSION,
} from '@revealui/security/security-path-classifier';
import type { GitHubAppClient, GitTreeEntry, PullRequestFile } from './github-app.js';
import { GitHubAppError } from './github-app.js';
import {
  MAX_REVIEW_BLOB_BYTES,
  MAX_REVIEW_CONTENT_BYTES,
  MAX_REVIEW_FILES,
} from './review-limits.js';

export interface ManifestFile {
  path: string;
  previousPath?: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'changed';
  base?: Pick<GitTreeEntry, 'mode' | 'type' | 'sha' | 'size'>;
  head?: Pick<GitTreeEntry, 'mode' | 'type' | 'sha' | 'size'>;
  additions: number;
  deletions: number;
  changes: number;
}

export interface ChangedFileManifest {
  files: ManifestFile[];
  fileCount: number;
  sha256: string;
}

export interface ChangedFileContent {
  path: string;
  side: 'base' | 'head';
  blobSha: string;
  sha256: string;
  text: string;
}

export interface PullRequestSnapshot {
  repositoryId: number;
  headRepositoryId: number;
  headRepositoryFullName: string;
  pullRequest: number;
  state: string;
  draft: boolean;
  baseRef: string;
  headSha: string;
  headTreeSha: string;
  baseSha: string;
  baseTreeSha: string;
  manifest: ChangedFileManifest;
  content: ChangedFileContent[];
  securityClassification: {
    classifierVersion: string;
    sensitivePaths: string[];
  };
}

/** Cache only verified, immutable base/head content; PR state and checks remain fresh. */
export class PullRequestSnapshotCache {
  private readonly entries = new Map<string, PullRequestSnapshot>();

  get(
    repositoryId: number,
    pullRequest: number,
    headSha: string,
    baseSha: string,
    headRepositoryId: number,
    headRepositoryFullName: string,
  ) {
    const key = `${repositoryId}:${pullRequest}:${headSha}:${baseSha}:${headRepositoryId}:${headRepositoryFullName}`;
    const snapshot = this.entries.get(key);
    if (snapshot) {
      this.entries.delete(key);
      this.entries.set(key, snapshot);
    }
    return snapshot;
  }

  set(snapshot: PullRequestSnapshot): void {
    const key = `${snapshot.repositoryId}:${snapshot.pullRequest}:${snapshot.headSha}:${snapshot.baseSha}:${snapshot.headRepositoryId}:${snapshot.headRepositoryFullName}`;
    this.entries.delete(key);
    this.entries.set(key, snapshot);
    while (this.entries.size > 4) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export async function fetchPullRequestSnapshot(
  client: GitHubAppClient,
  pullRequest: number,
  cache?: PullRequestSnapshotCache,
): Promise<PullRequestSnapshot> {
  const pr = await client.getPullRequest(pullRequest);
  const head = record(pr.head);
  const base = record(pr.base);
  const headRepository = record(head.repo);
  const headRepositoryId = headRepository.id;
  const headRepositoryFullName = headRepository.full_name;
  if (
    !Number.isSafeInteger(headRepositoryId) ||
    Number(headRepositoryId) <= 0 ||
    typeof headRepositoryFullName !== 'string' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(headRepositoryFullName)
  )
    fail('invalid_head_repository');
  const headSha = sha(head.sha);
  const baseSha = sha(base.sha);
  const state = typeof pr.state === 'string' ? pr.state : fail('invalid_pull_request_state');
  const draft = typeof pr.draft === 'boolean' ? pr.draft : fail('invalid_pull_request_state');
  const baseRef = typeof base.ref === 'string' ? base.ref : fail('invalid_pull_request_ref');
  const fileCount = pr.changed_files;
  if (!Number.isSafeInteger(fileCount) || Number(fileCount) < 0)
    fail('invalid_pull_request_file_count');
  if (Number(fileCount) > MAX_REVIEW_FILES) fail('review_file_limit');
  const cached = cache?.get(
    client.repositoryId,
    pullRequest,
    headSha,
    baseSha,
    Number(headRepositoryId),
    headRepositoryFullName as string,
  );
  if (cached) {
    if (cached.manifest.fileCount !== fileCount) fail('incomplete_pull_request_files');
    return { ...cached, state, draft, baseRef };
  }
  const [headTreeSha, baseTreeSha, files] = await Promise.all([
    client.getCommitTree(headSha),
    client.getCommitTree(baseSha),
    client.listPullRequestFiles(pullRequest),
  ]);
  if (files.length !== fileCount) fail('incomplete_pull_request_files');
  const [headTree, baseTree] = await Promise.all([
    client.getTree(headTreeSha),
    client.getTree(baseTreeSha),
  ]);
  const manifest = buildChangedFileManifest(files, baseTree, headTree);
  const content = await fetchChangedFileContent(client, manifest);
  const symlinkTargets = validateChangedSymlinks(manifest, content, baseTree, headTree);
  const snapshot: PullRequestSnapshot = {
    repositoryId: client.repositoryId,
    headRepositoryId: Number(headRepositoryId),
    headRepositoryFullName: headRepositoryFullName as string,
    pullRequest,
    state,
    draft,
    baseRef,
    headSha,
    headTreeSha,
    baseSha,
    baseTreeSha,
    manifest,
    content,
    securityClassification: classifyManifestSecurity(manifest, symlinkTargets),
  };
  const fresh = await client.getPullRequest(pullRequest);
  const freshHead = record(fresh.head);
  const freshBase = record(fresh.base);
  const freshHeadRepository = record(freshHead.repo);
  if (
    freshHead.sha !== headSha ||
    freshBase.sha !== baseSha ||
    freshHeadRepository.id !== headRepositoryId ||
    freshHeadRepository.full_name !== headRepositoryFullName ||
    freshBase.ref !== baseRef ||
    fresh.state !== state ||
    fresh.draft !== draft ||
    fresh.changed_files !== fileCount
  )
    fail('review_snapshot_changed');
  cache?.set(snapshot);
  return snapshot;
}

export async function fetchChangedFileContent(
  client: Pick<GitHubAppClient, 'getBlob'>,
  manifest: ChangedFileManifest,
): Promise<ChangedFileContent[]> {
  if (manifest.fileCount > MAX_REVIEW_FILES) fail('review_file_limit');
  const refs = manifest.files.flatMap((file) => [
    ...(file.base
      ? [{ path: file.previousPath ?? file.path, side: 'base' as const, entry: file.base }]
      : []),
    ...(file.head ? [{ path: file.path, side: 'head' as const, entry: file.head }] : []),
  ]);
  for (const ref of refs) {
    if (ref.entry.type !== 'blob' || !['100644', '100755', '120000'].includes(ref.entry.mode))
      fail('unsupported_review_file_type');
    if (typeof ref.entry.size === 'number' && ref.entry.size > MAX_REVIEW_BLOB_BYTES)
      fail('review_blob_limit');
  }
  const uniqueRefs = [...new Map(refs.map((ref) => [ref.entry.sha, ref])).entries()];
  const blobs = new Map<string, string>();
  let totalBytes = 0;
  let nextRef = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(8, uniqueRefs.length) }, async () => {
    while (!failed) {
      const indexed = uniqueRefs[nextRef++];
      if (!indexed) return;
      const [blobSha, ref] = indexed;
      try {
        const blob = await client.getBlob(blobSha);
        if (!Number.isSafeInteger(blob.size) || blob.size < 0 || blob.size > MAX_REVIEW_BLOB_BYTES)
          fail('review_blob_limit');
        const encoded = blob.content.replace(/\s/g, '');
        const maxEncodedBytes = Math.ceil(MAX_REVIEW_BLOB_BYTES / 3) * 4;
        if (encoded.length > maxEncodedBytes || encoded.length % 4 !== 0)
          fail('invalid_review_blob_encoding');
        const bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded) fail('invalid_review_blob_encoding');
        if (bytes.length !== blob.size || bytes.length > MAX_REVIEW_BLOB_BYTES)
          fail('review_blob_size_mismatch');
        totalBytes += bytes.length;
        if (totalBytes > MAX_REVIEW_CONTENT_BYTES) fail('review_content_limit');
        const objectHash = createHash(ref.entry.sha.length === 40 ? 'sha1' : 'sha256')
          .update(`blob ${bytes.length}\0`, 'utf8')
          .update(bytes)
          .digest('hex');
        if (objectHash !== ref.entry.sha) fail('review_blob_hash_mismatch');
        if (bytes.includes(0)) fail('binary_review_file');
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          fail('non_utf8_review_file');
        }
        blobs.set(blobSha, text);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
  const contents: ChangedFileContent[] = refs.map((ref) => {
    const text = blobs.get(ref.entry.sha);
    if (text === undefined) fail('review_blob_missing');
    return {
      path: ref.path,
      side: ref.side,
      blobSha: ref.entry.sha,
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      text,
    };
  });
  contents.sort(
    (left, right) => left.path.localeCompare(right.path) || left.side.localeCompare(right.side),
  );
  return contents;
}

export function classifyManifestSecurity(
  manifest: ChangedFileManifest,
  symlinkTargets: readonly string[] = [],
) {
  const paths = manifest.files.flatMap((file) =>
    file.previousPath ? [file.path, file.previousPath] : [file.path],
  );
  paths.push(...symlinkTargets);
  return {
    classifierVersion: SECURITY_SNAPSHOT_CLASSIFIER_VERSION,
    sensitivePaths: classifySecurityPathsAtApiLimit(paths, manifest.fileCount),
  };
}

/** Resolve changed symlinks against the matching, SHA-bound Git tree. */
export function validateChangedSymlinks(
  manifest: ChangedFileManifest,
  content: readonly ChangedFileContent[],
  baseEntries: readonly GitTreeEntry[],
  headEntries: readonly GitTreeEntry[],
): string[] {
  const trees = { base: treeIndex(baseEntries), head: treeIndex(headEntries) };
  const contentBySide = new Map(content.map((row) => [`${row.side}:${row.path}`, row]));
  const targets: string[] = [];
  for (const file of manifest.files) {
    for (const side of ['base', 'head'] as const) {
      const entry = file[side];
      if (entry?.mode !== '120000') continue;
      const path = side === 'base' ? (file.previousPath ?? file.path) : file.path;
      const link = contentBySide.get(`${side}:${path}`);
      if (!link || link.blobSha !== entry.sha) fail('invalid_review_symlink');
      const raw = link.text;
      if (
        !raw ||
        raw.length > 4096 ||
        raw.startsWith('/') ||
        raw.includes('\\') ||
        [...raw].some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })
      )
        fail('unsafe_review_symlink');
      const target = posix.normalize(posix.join(posix.dirname(path), raw));
      if (target === '.' || target === '..' || target.startsWith('../'))
        fail('unsafe_review_symlink');
      const targetEntry = trees[side].get(target);
      if (targetEntry?.type !== 'blob') fail('dangling_review_symlink');
      // Chained symlinks and submodules need their own complete resolution model.
      if (!['100644', '100755'].includes(targetEntry.mode))
        fail('unsupported_review_symlink_target');
      targets.push(target);
    }
  }
  return targets;
}

export function buildChangedFileManifest(
  files: readonly PullRequestFile[],
  baseEntries: readonly GitTreeEntry[],
  headEntries: readonly GitTreeEntry[],
): ChangedFileManifest {
  const base = treeIndex(baseEntries);
  const head = treeIndex(headEntries);
  const seen = new Set<string>();
  const manifestFiles = files.map((file): ManifestFile => {
    if (seen.has(file.filename)) fail('duplicate_pull_request_file');
    seen.add(file.filename);
    if (!isManifestStatus(file.status)) fail('unsupported_file_status');
    const previousPath = file.previous_filename;
    if (
      (file.status === 'renamed') !==
      (typeof previousPath === 'string' && previousPath.length > 0)
    )
      fail('ambiguous_rename');
    const oldPath = previousPath ?? file.filename;
    const baseEntry = base.get(oldPath);
    const headEntry = head.get(file.filename);
    if (file.status === 'added' && (baseEntry || !headEntry)) fail('manifest_tree_mismatch');
    if (file.status === 'removed' && (!baseEntry || headEntry)) fail('manifest_tree_mismatch');
    if (file.status !== 'added' && file.status !== 'removed' && !(baseEntry && headEntry))
      fail('manifest_tree_mismatch');
    if (headEntry && file.sha !== headEntry.sha) fail('manifest_blob_mismatch');
    const row: ManifestFile = {
      path: file.filename,
      ...(previousPath ? { previousPath } : {}),
      status: file.status,
      ...(baseEntry ? { base: leaf(baseEntry) } : {}),
      ...(headEntry ? { head: leaf(headEntry) } : {}),
      additions: file.additions,
      deletions: file.deletions,
      changes: file.changes,
    };
    return row;
  });
  manifestFiles.sort((left, right) => left.path.localeCompare(right.path));
  const canonical = JSON.stringify(manifestFiles);
  return {
    files: manifestFiles,
    fileCount: manifestFiles.length,
    sha256: createHash('sha256').update(canonical, 'utf8').digest('hex'),
  };
}

function treeIndex(entries: readonly GitTreeEntry[]): Map<string, GitTreeEntry> {
  const index = new Map<string, GitTreeEntry>();
  for (const entry of entries) {
    if (entry.type === 'tree') continue;
    if (index.has(entry.path)) fail('duplicate_tree_path');
    index.set(entry.path, entry);
  }
  return index;
}

function leaf(entry: GitTreeEntry): Pick<GitTreeEntry, 'mode' | 'type' | 'sha' | 'size'> {
  return {
    mode: entry.mode,
    type: entry.type,
    sha: entry.sha,
    ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return fail('invalid_pull_request_ref');
  return value as Record<string, unknown>;
}

function sha(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40,64}$/.test(value))
    return fail('invalid_pull_request_sha');
  return value;
}

function isManifestStatus(value: PullRequestFile['status']): value is ManifestFile['status'] {
  return ['added', 'removed', 'modified', 'renamed', 'changed'].includes(value);
}

function fail(code: string): never {
  throw new GitHubAppError(code);
}
