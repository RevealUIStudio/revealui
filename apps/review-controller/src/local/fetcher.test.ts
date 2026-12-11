import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitTreeEntry, PullRequestFile } from '../github-app.js';
import { MAX_REVIEW_BLOB_BYTES } from '../review-limits.js';
import { REVIEWER_MODE_FILE } from '../reviewer-mode-lock.js';
import {
  fetchLaptopReviewInput,
  LAPTOP_REVIEW_REPOSITORY,
  type LaptopFetchClient,
  runLaptopFetch,
  SECURITY_PATHS_FILE,
} from './fetcher.js';
import {
  canonicalJson,
  encodeLaptopManifest,
  sha256Hex,
  verifyLaptopManifest,
} from './manifest.js';
import { readLaptopReviewInput, writeLaptopReviewInput } from './spool.js';
import { isSha256Hex } from './text-shape.js';

const REPO_ID = 4242;
const BASE_SHA = 'b'.repeat(40);
const HEAD_SHA = 'c'.repeat(40);
const BASE_TREE = 'd'.repeat(40);
const HEAD_TREE = 'e'.repeat(40);

const gitSha = (bytes: Buffer) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

interface Change {
  path: string;
  base?: string | Buffer;
  head?: string | Buffer;
  headMode?: GitTreeEntry['mode'];
  previousPath?: string;
}

function fixture(
  changes: Change[],
  options: { markers?: unknown; pr?: Record<string, unknown>; modeFile?: string | null } = {},
) {
  const blobs = new Map<string, Buffer>();
  const entry = (path: string, content: string | Buffer, mode: GitTreeEntry['mode'] = '100644') => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const sha = gitSha(bytes);
    blobs.set(sha, bytes);
    return { path, mode, type: 'blob' as const, sha, size: bytes.length };
  };
  const markerText =
    options.markers === undefined
      ? JSON.stringify({ markers: ['routes/billing'] })
      : (options.markers as string | null);
  const baseTree: GitTreeEntry[] =
    markerText === null ? [] : [entry(SECURITY_PATHS_FILE, markerText)];
  const modeText =
    options.modeFile === undefined ? '{"version":1,"mode":"laptop"}\n' : options.modeFile;
  if (modeText !== null) baseTree.push(entry(REVIEWER_MODE_FILE, modeText));
  const headTree: GitTreeEntry[] = [];
  const files: PullRequestFile[] = [];
  for (const change of changes) {
    const oldPath = change.previousPath ?? change.path;
    const baseEntry = change.base === undefined ? undefined : entry(oldPath, change.base);
    const headEntry =
      change.head === undefined ? undefined : entry(change.path, change.head, change.headMode);
    if (baseEntry) baseTree.push(baseEntry);
    if (headEntry) headTree.push(headEntry);
    files.push({
      filename: change.path,
      ...(change.previousPath ? { previous_filename: change.previousPath } : {}),
      status: change.previousPath
        ? 'renamed'
        : !baseEntry
          ? 'added'
          : !headEntry
            ? 'removed'
            : 'modified',
      sha: headEntry ? headEntry.sha : null,
      additions: 1,
      deletions: 1,
      changes: 2,
    });
  }
  const repo = { id: REPO_ID, full_name: LAPTOP_REVIEW_REPOSITORY, fork: false };
  const pr = {
    number: 7,
    state: 'open',
    draft: false,
    head: { sha: HEAD_SHA, ref: 'feat/x', repo },
    base: { sha: BASE_SHA, ref: 'test', repo },
    ...options.pr,
  };
  const client = {
    getPullRequest: vi.fn(async () => pr),
    getCommitTree: vi.fn(async (sha: string) => (sha === HEAD_SHA ? HEAD_TREE : BASE_TREE)),
    getTree: vi.fn(async (sha: string) => (sha === HEAD_TREE ? headTree : baseTree)),
    listPullRequestFiles: vi.fn(async () => files),
    getBlob: vi.fn(async (sha: string) => {
      const bytes = blobs.get(sha);
      if (!bytes) throw new Error('missing blob');
      return {
        sha,
        size: bytes.length,
        content: bytes.toString('base64'),
        encoding: 'base64' as const,
      };
    }),
  } satisfies LaptopFetchClient;
  return { client, blobs, baseTree, headTree };
}

const fetch7 = (client: LaptopFetchClient) =>
  fetchLaptopReviewInput(client, { repositoryId: REPO_ID, pullRequest: 7 });

describe('laptop fetcher', () => {
  it('reads the exact snapshot and writes a manifest with per-file sha256 and size', async () => {
    const { client } = fixture([{ path: 'docs/guide.md', base: 'old\n', head: 'new words\n' }]);
    const result = await fetch7(client);
    if (result.status !== 'ready') throw new Error('expected ready');
    const { manifest } = result;
    expect(manifest).toMatchObject({
      version: 1,
      repository: 'RevealUIStudio/revealui',
      repositoryId: REPO_ID,
      pullRequest: 7,
      baseRef: 'test',
      baseSha: BASE_SHA,
      baseTreeSha: BASE_TREE,
      headSha: HEAD_SHA,
      headTreeSha: HEAD_TREE,
      prechecks: { needsHuman: false, hits: [] },
    });
    expect(isSha256Hex(manifest.changedFileManifestSha256)).toBe(true);
    expect(manifest.securityPathsSha256).toBe(
      sha256Hex(JSON.stringify({ markers: ['routes/billing'] })),
    );
    expect(manifest.files).toEqual([
      {
        path: 'docs/guide.md',
        status: 'modified',
        additions: 1,
        deletions: 1,
        base: {
          mode: '100644',
          type: 'blob',
          gitSha: gitSha(Buffer.from('old\n')),
          size: 4,
          sha256: sha256Hex('old\n'),
          binary: false,
        },
        head: {
          mode: '100644',
          type: 'blob',
          gitSha: gitSha(Buffer.from('new words\n')),
          size: 10,
          sha256: sha256Hex('new words\n'),
          binary: false,
        },
      },
    ]);
    expect(result.content).toEqual(
      [
        { sha256: sha256Hex('old\n'), text: 'old\n' },
        { sha256: sha256Hex('new words\n'), text: 'new words\n' },
      ].sort((a, b) => a.sha256.localeCompare(b.sha256)),
    );
    const encoded = encodeLaptopManifest(manifest);
    expect(encoded.bytes.toString('utf8')).toBe(canonicalJson(manifest));
    expect(
      verifyLaptopManifest(encoded.bytes, `${encoded.sha256}\n`, LAPTOP_REVIEW_REPOSITORY),
    ).toEqual(manifest);
  });

  it('reads SECURITY_PATHS markers from the base commit only', async () => {
    const { client, baseTree } = fixture([
      { path: 'apps/api/src/routes/billing/plan.ts', base: 'a\n', head: 'b\n' },
    ]);
    const result = await fetch7(client);
    if (result.status !== 'ready') throw new Error('expected ready');
    expect(result.manifest.prechecks).toEqual({
      needsHuman: true,
      hits: [{ rule: 'security_path_marker', path: 'apps/api/src/routes/billing/plan.ts' }],
    });
    const markerSha = baseTree.find((entry) => entry.path === SECURITY_PATHS_FILE)?.sha;
    expect(client.getBlob).toHaveBeenCalledWith(markerSha);
  });

  it('fails closed when the base has no readable marker file', async () => {
    for (const markers of [null, '{"markers": []}', 'not json']) {
      const { client } = fixture([{ path: 'docs/a.md', base: 'a\n', head: 'b\n' }], { markers });
      const result = await fetch7(client);
      if (result.status !== 'ready') throw new Error('expected ready');
      expect(result.manifest.prechecks.hits).toContainEqual({
        rule: 'security_paths_unreadable',
        path: null,
      });
    }
  });

  it.each([
    ['not_open', { state: 'closed' }],
    ['draft', { draft: true }],
    [
      'fork_or_foreign_head',
      { head: { sha: HEAD_SHA, repo: { id: 9, full_name: 'someone/revealui', fork: true } } },
    ],
    [
      'fork_or_foreign_head',
      {
        head: {
          sha: HEAD_SHA,
          repo: { id: REPO_ID, full_name: LAPTOP_REVIEW_REPOSITORY, fork: true },
        },
      },
    ],
    ['fork_or_foreign_head', { head: { sha: HEAD_SHA, repo: null } }],
    [
      'foreign_base',
      {
        base: {
          sha: BASE_SHA,
          ref: 'test',
          repo: { id: 9, full_name: 'someone/revealui', fork: false },
        },
      },
    ],
    [
      'base_not_test',
      {
        base: {
          sha: BASE_SHA,
          ref: 'main',
          repo: { id: REPO_ID, full_name: LAPTOP_REVIEW_REPOSITORY, fork: false },
        },
      },
    ],
  ])('skips %s before reading any tree, file or blob', async (reason, pr) => {
    const { client } = fixture([{ path: 'docs/a.md', base: 'a\n', head: 'b\n' }], { pr });
    expect(await fetch7(client)).toEqual({ status: 'skipped', pullRequest: 7, reason });
    expect(client.getCommitTree).not.toHaveBeenCalled();
    expect(client.listPullRequestFiles).not.toHaveBeenCalled();
    expect(client.getBlob).not.toHaveBeenCalled();
  });

  it('hashes a binary file but never keeps its bytes as text', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x00, 0x01]);
    const { client } = fixture([{ path: 'docs/logo.png', head: bytes }]);
    const result = await fetch7(client);
    if (result.status !== 'ready') throw new Error('expected ready');
    expect(result.manifest.files[0]?.head).toMatchObject({
      sha256: sha256Hex(bytes),
      size: 4,
      binary: true,
    });
    expect(result.manifest.prechecks.hits).toContainEqual({
      rule: 'binary_file',
      path: 'docs/logo.png',
    });
    expect(result.content).toEqual([]);
  });

  it('does not read an oversize blob and records it as a hit', async () => {
    const { client, headTree } = fixture([{ path: 'docs/big.md', head: 'x\n' }]);
    const big = headTree[0];
    if (!big) throw new Error('fixture');
    big.size = MAX_REVIEW_BLOB_BYTES + 1;
    const result = await fetch7(client);
    if (result.status !== 'ready') throw new Error('expected ready');
    expect(result.manifest.files[0]?.head).toMatchObject({
      size: MAX_REVIEW_BLOB_BYTES + 1,
      sha256: null,
      binary: null,
    });
    expect(result.manifest.prechecks.hits).toContainEqual({
      rule: 'oversize_file',
      path: 'docs/big.md',
    });
    expect(client.getBlob).not.toHaveBeenCalledWith(big.sha);
  });

  it('stops when blob bytes do not match the tree object id', async () => {
    const { client, blobs, baseTree } = fixture([{ path: 'docs/a.md', base: 'a\n', head: 'b\n' }]);
    const modeSha = baseTree.find((entry) => entry.path === REVIEWER_MODE_FILE)?.sha;
    for (const [sha] of blobs) if (sha !== modeSha) blobs.set(sha, Buffer.from('tampered\n'));
    await expect(fetch7(client)).rejects.toMatchObject({ code: 'review_blob_size_mismatch' });
  });

  describe('committed reviewer mode at the base commit (P2-1)', () => {
    const change = [{ path: 'docs/a.md', base: 'a\n', head: 'b\n' }];
    it.each([
      { label: 'missing', modeFile: null },
      { label: 'off', modeFile: '{"version":1,"mode":"off"}' },
      { label: 'cloud', modeFile: '{"version":1,"mode":"cloud"}' },
      { label: 'an unknown mode', modeFile: '{"version":1,"mode":"both"}' },
      { label: 'a wrong version', modeFile: '{"version":2,"mode":"laptop"}' },
      { label: 'carrying an extra key', modeFile: '{"version":1,"mode":"laptop","force":true}' },
      {
        label: 'carrying a duplicate key',
        modeFile: '{"version":1,"mode":"cloud","mode":"laptop"}',
      },
      { label: 'not JSON', modeFile: 'mode: laptop' },
    ])('skips before any file content read when the mode file is $label', async ({ modeFile }) => {
      const { client } = fixture(change, { modeFile });
      await expect(fetch7(client)).resolves.toEqual({
        status: 'skipped',
        pullRequest: 7,
        reason: 'mode_lock_not_laptop',
      });
      const modeReads = modeFile === null ? 0 : 1;
      expect(client.getBlob).toHaveBeenCalledTimes(modeReads);
    });

    it('skips when the mode file blob does not match its tree object id', async () => {
      const { client, blobs, baseTree } = fixture(change);
      const modeSha = baseTree.find((entry) => entry.path === REVIEWER_MODE_FILE)?.sha ?? '';
      blobs.set(modeSha, Buffer.from('{"version":1,"mode":"laptop"}\n'.replace('laptop', 'lapto')));
      const result = await fetch7(client);
      expect(result).toMatchObject({ status: 'skipped', reason: 'mode_lock_not_laptop' });
    });

    it('skips when the mode file is a symlink rather than a regular file', async () => {
      const { client, baseTree } = fixture(change);
      const entry = baseTree.find((item) => item.path === REVIEWER_MODE_FILE);
      if (!entry) throw new Error('expected mode entry');
      entry.mode = '120000';
      await expect(fetch7(client)).resolves.toMatchObject({ reason: 'mode_lock_not_laptop' });
      expect(client.getBlob).not.toHaveBeenCalled();
    });

    it('never writes a spool entry when the base names another mode', async () => {
      const { client } = fixture(change, { modeFile: '{"version":1,"mode":"cloud"}' });
      const root = await mkdtemp(join(tmpdir(), 'rvw-mode-'));
      try {
        const run = await runLaptopFetch({
          env: { REVEALFLEET_REVIEWER_MODE: 'laptop' },
          client: () => client,
          repositoryId: REPO_ID,
          pullRequest: 7,
          spoolRoot: root,
        });
        expect(run).toMatchObject({ status: 'skipped', reason: 'mode_lock_not_laptop' });
        expect(await readdir(root)).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe('laptop mode backend and spool', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-spool-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('does nothing and builds no client unless the mode is laptop', async () => {
    for (const env of [
      {},
      { REVEALFLEET_REVIEWER_MODE: 'off' },
      { REVEALFLEET_REVIEWER_MODE: 'cloud' },
    ]) {
      const factory = vi.fn();
      const run = await runLaptopFetch({
        env,
        client: factory,
        repositoryId: REPO_ID,
        pullRequest: 7,
        spoolRoot: root,
      });
      expect(run.status).toBe('not_laptop_mode');
      expect(factory).not.toHaveBeenCalled();
    }
    await expect(
      runLaptopFetch({
        env: { REVEALFLEET_REVIEWER_MODE: 'Laptop' },
        client: vi.fn(),
        repositoryId: REPO_ID,
        pullRequest: 7,
        spoolRoot: root,
      }),
    ).rejects.toThrow('REVEALFLEET_REVIEWER_MODE must be one of');
    expect(await readdir(root)).toEqual([]);
  });

  it('writes one entry per head with blobs named by hash, then refuses to overwrite it', async () => {
    const { client } = fixture([
      { path: 'docs/a.md', base: 'a\n', head: 'b\n' },
      { path: 'docs/logo.png', head: Buffer.from([0, 1, 2]) },
    ]);
    const run = await runLaptopFetch({
      env: { REVEALFLEET_REVIEWER_MODE: 'laptop' },
      client: () => client,
      repositoryId: REPO_ID,
      pullRequest: 7,
      spoolRoot: root,
    });
    if (run.status !== 'written') throw new Error('expected written');
    expect(run.needsHuman).toBe(true);
    expect(run.directory).toBe(join(root, `RevealUIStudio-revealui-7-${HEAD_SHA}`));
    expect(await readdir(root)).toEqual([`RevealUIStudio-revealui-7-${HEAD_SHA}`]);
    expect((await readdir(run.directory)).sort()).toEqual([
      'blobs',
      'manifest.json',
      'manifest.sha256',
    ]);
    expect((await readdir(join(run.directory, 'blobs'))).sort()).toEqual(
      [sha256Hex('a\n'), sha256Hex('b\n')].sort(),
    );
    expect((await stat(join(run.directory, 'manifest.json'))).mode & 0o777).toBe(0o640);
    expect((await stat(run.directory)).mode & 0o777).toBe(0o750);
    expect(await readFile(join(run.directory, 'manifest.sha256'), 'utf8')).toBe(
      `${run.manifestSha256}\n`,
    );

    const read = await readLaptopReviewInput(run.directory, LAPTOP_REVIEW_REPOSITORY);
    expect(read.manifestSha256).toBe(run.manifestSha256);
    expect([...read.blobs.values()].sort()).toEqual(['a\n', 'b\n']);

    const again = await fetch7(client);
    if (again.status !== 'ready') throw new Error('expected ready');
    await expect(writeLaptopReviewInput(root, again)).rejects.toMatchObject({
      code: 'spool_entry_exists',
    });
    expect(await readdir(root)).toEqual([`RevealUIStudio-revealui-7-${HEAD_SHA}`]);
  });

  it('refuses a tampered manifest or blob when reading the entry back', async () => {
    const { client } = fixture([{ path: 'docs/a.md', base: 'a\n', head: 'b\n' }]);
    const result = await fetch7(client);
    if (result.status !== 'ready') throw new Error('expected ready');
    const { directory } = await writeLaptopReviewInput(root, result);
    const manifestPath = join(directory, 'manifest.json');
    const original = await readFile(manifestPath, 'utf8');
    await writeFile(manifestPath, original.replace('"needsHuman":false', '"needsHuman":true'));
    await expect(readLaptopReviewInput(directory, LAPTOP_REVIEW_REPOSITORY)).rejects.toMatchObject({
      code: 'laptop_manifest_hash_mismatch',
    });
    await writeFile(manifestPath, original);
    await writeFile(join(directory, 'blobs', sha256Hex('b\n')), 'c\n');
    await expect(readLaptopReviewInput(directory, LAPTOP_REVIEW_REPOSITORY)).rejects.toMatchObject({
      code: 'spool_blob_hash_mismatch',
    });
  });

  it('refuses a relative spool root and a blob whose text does not match its name', async () => {
    const { client } = fixture([{ path: 'docs/a.md', base: 'a\n', head: 'b\n' }]);
    const result = await fetch7(client);
    if (result.status !== 'ready') throw new Error('expected ready');
    await expect(writeLaptopReviewInput('relative/spool', result)).rejects.toMatchObject({
      code: 'invalid_spool_root',
    });
    await expect(
      writeLaptopReviewInput(root, { ...result, content: [{ sha256: sha256Hex('x'), text: 'y' }] }),
    ).rejects.toMatchObject({ code: 'spool_blob_hash_mismatch' });
    expect(await readdir(root)).toEqual([]);
  });
});
