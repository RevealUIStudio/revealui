import { createHash } from 'node:crypto';
import type { GitTreeEntry } from './github-app.js';
import {
  MAX_REVIEW_BLOB_BYTES,
  MAX_REVIEW_CONTENT_BYTES,
  MAX_REVIEW_FILES,
} from './review-limits.js';

export class PublisherError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export function publisherFail(code: string): never {
  throw new PublisherError(code);
}
export const publisherSha = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
export function publisherControl(value: string, multiline = false): boolean {
  // Native Git paths and GitHub JSON must retain the exact submitted UTF-8 bytes.
  // Lone UTF-16 surrogates otherwise become replacement characters on encoding.
  if (Buffer.from(value, 'utf8').toString('utf8') !== value) return true;
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && !(multiline && [9, 10, 13].includes(code)));
  });
}
export function publisherPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.includes('\\') &&
    !publisherControl(value) &&
    !value.startsWith('/') &&
    value.split('/').length <= 64 &&
    value
      .split('/')
      .every(
        (part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git',
      )
  );
}
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === keys.sort().join(',')
  );
}
export interface PublisherFile {
  readonly path: string;
  readonly mode: '100644' | '100755';
  readonly baseBlobSha: string | null;
  readonly contentBase64: string | null;
  readonly sha256: string | null;
}
export interface PublisherManifest {
  readonly version: 1;
  readonly submissionId: string;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly baseSha: string;
  readonly baseTreeSha: string;
  readonly candidateTreeSha: string;
  readonly title: string;
  readonly body: string;
  readonly files: readonly PublisherFile[];
}
export function parsePublisherManifest(value: unknown): PublisherManifest {
  if (
    !exact(value, [
      'version',
      'submissionId',
      'repositoryId',
      'repositoryFullName',
      'baseSha',
      'baseTreeSha',
      'candidateTreeSha',
      'title',
      'body',
      'files',
    ]) ||
    value.version !== 1 ||
    typeof value.submissionId !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(value.submissionId) ||
    !Number.isSafeInteger(value.repositoryId) ||
    Number(value.repositoryId) <= 0 ||
    typeof value.repositoryFullName !== 'string' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.repositoryFullName) ||
    !publisherSha(value.baseSha) ||
    !publisherSha(value.baseTreeSha) ||
    !publisherSha(value.candidateTreeSha) ||
    typeof value.title !== 'string' ||
    !value.title.trim() ||
    value.title.length > 256 ||
    publisherControl(value.title) ||
    typeof value.body !== 'string' ||
    Buffer.byteLength(value.body) > 4096 ||
    publisherControl(value.body, true) ||
    !Array.isArray(value.files) ||
    !value.files.length ||
    value.files.length > MAX_REVIEW_FILES
  )
    publisherFail('publisher_invalid_manifest');
  const paths = new Set<string>();
  let total = 0;
  const files = value.files
    .map((file): PublisherFile => {
      if (
        !(
          exact(file, ['path', 'mode', 'baseBlobSha', 'contentBase64', 'sha256']) &&
          publisherPath(file.path)
        ) ||
        paths.has(file.path) ||
        !['100644', '100755'].includes(String(file.mode)) ||
        !(file.baseBlobSha === null || publisherSha(file.baseBlobSha))
      )
        publisherFail('publisher_invalid_file');
      paths.add(file.path);
      if (file.contentBase64 === null) {
        if (file.sha256 !== null || !publisherSha(file.baseBlobSha))
          publisherFail('publisher_invalid_delete');
      } else {
        if (
          typeof file.contentBase64 !== 'string' ||
          file.contentBase64.length > Math.ceil(MAX_REVIEW_BLOB_BYTES / 3) * 4 ||
          typeof file.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(file.sha256)
        )
          publisherFail('publisher_blob_limit');
        const bytes = Buffer.from(file.contentBase64, 'base64');
        total += bytes.length;
        if (
          bytes.toString('base64') !== file.contentBase64 ||
          bytes.length > MAX_REVIEW_BLOB_BYTES ||
          total > MAX_REVIEW_CONTENT_BYTES
        )
          publisherFail('publisher_blob_limit');
        if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
          publisherFail('publisher_blob_hash_mismatch');
      }
      return Object.freeze({
        path: file.path,
        mode: file.mode as PublisherFile['mode'],
        baseBlobSha: file.baseBlobSha as string | null,
        contentBase64: file.contentBase64 as string | null,
        sha256: file.sha256 as string | null,
      });
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const path of paths)
    if ([...paths].some((other) => other.startsWith(`${path}/`)))
      publisherFail('publisher_path_conflict');
  return Object.freeze({
    version: 1,
    submissionId: value.submissionId,
    repositoryId: Number(value.repositoryId),
    repositoryFullName: value.repositoryFullName,
    baseSha: value.baseSha,
    baseTreeSha: value.baseTreeSha,
    candidateTreeSha: value.candidateTreeSha,
    title: value.title,
    body: value.body,
    files: Object.freeze(files),
  });
}
export const publisherDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function gitBlobSha(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** Verify complete recursive metadata by rebuilding every native Git tree object. */
export function publisherTree(entries: readonly GitTreeEntry[]): string {
  const directories = new Map<string, Map<string, { mode: string; sha: string }>>([
    ['', new Map()],
  ]);
  const declared = new Map<string, string>();
  const paths = new Set<string>();
  for (const entry of entries) {
    if (
      !publisherPath(entry.path) ||
      paths.has(entry.path) ||
      !publisherSha(entry.sha) ||
      !(
        (entry.type === 'tree' && entry.mode === '040000') ||
        (entry.type === 'commit' && entry.mode === '160000') ||
        (entry.type === 'blob' && ['100644', '100755', '120000'].includes(entry.mode))
      )
    )
      publisherFail('publisher_invalid_tree');
    paths.add(entry.path);
    const parts = entry.path.split('/');
    const name = parts.pop();
    if (!name) publisherFail('publisher_invalid_tree');
    const parent = parts.join('/');
    let current = '';
    for (const part of parts) {
      const next = current ? `${current}/${part}` : part;
      if (!directories.has(next)) directories.set(next, new Map());
      current = next;
    }
    if (entry.type === 'tree') {
      declared.set(entry.path, entry.sha);
      if (!directories.has(entry.path)) directories.set(entry.path, new Map());
    } else {
      const directory = directories.get(parent);
      if (!directory) publisherFail('publisher_invalid_tree');
      directory.set(name, { mode: entry.mode, sha: entry.sha });
    }
  }
  const compute = (path: string): string => {
    const source = directories.get(path);
    if (!source) publisherFail('publisher_invalid_tree');
    const children = new Map(source);
    for (const directory of directories.keys())
      if (
        directory &&
        directory.slice(0, directory.lastIndexOf('/') + 1).replace(/\/$/, '') === path
      ) {
        const name = directory.split('/').at(-1);
        if (!name) publisherFail('publisher_invalid_tree');
        if (children.has(name)) publisherFail('publisher_path_conflict');
        const sha = compute(directory);
        if (declared.has(directory) && declared.get(directory) !== sha)
          publisherFail('publisher_tree_hash_mismatch');
        children.set(name, { mode: '40000', sha });
      }
    const bytes = Buffer.concat(
      [...children.entries()]
        .sort(([a, av], [b, bv]) =>
          Buffer.compare(
            Buffer.from(a + (av.mode === '40000' ? '/' : '')),
            Buffer.from(b + (bv.mode === '40000' ? '/' : '')),
          ),
        )
        .flatMap(([name, entry]) => [
          Buffer.from(`${entry.mode} ${name}\0`),
          Buffer.from(entry.sha, 'hex'),
        ]),
    );
    return createHash('sha1').update(`tree ${bytes.length}\0`).update(bytes).digest('hex');
  };
  return compute('');
}
