import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  type ReviewControllerDatabase,
  reviewControllerSchema,
} from '@revealui/db/review-controller';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GitHubAppClient, type GitTreeEntry } from './github-app.js';
import { installationPermissions, publisherApiOperation } from './github-app-policy.js';
import { IsolatedAppPublisher, publisherErrorCode } from './publisher.js';
import {
  PostgresPublisherJournal,
  type PublisherJournal,
  type PublisherRecord,
  publisherAdvance,
  validatePublisherRecord,
} from './publisher-journal.js';
import {
  gitBlobSha,
  PublisherError,
  parsePublisherManifest,
  publisherTree,
} from './publisher-manifest.js';

const branchId = '12345678-1234-4123-8123-123456789abc';
const repository = { id: 300, full_name: 'synthetic/repository' };
const baseSha = 'a'.repeat(40);
const commitSha = 'b'.repeat(40);
const original = Buffer.from('requireGrant();\n');
const changed = Buffer.from('requireGrant();\nvalidateScope();\n');
const baseEntries: GitTreeEntry[] = [
  { path: 'src/auth.ts', mode: '100644', type: 'blob', sha: gitBlobSha(original) },
];
const changedEntries = [{ ...baseEntries[0], sha: gitBlobSha(changed) }];
const baseTree = publisherTree(baseEntries);
const changedTree = publisherTree(changedEntries);
const identity = {
  controllerAppId: 101,
  reviewerAppId: 102,
  botId: 103,
  botLogin: 'synthetic-publisher[bot]',
  baseBranch: 'test',
};
const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
function manifest() {
  return {
    version: 1,
    submissionId: 'request-one',
    repositoryId: 300,
    repositoryFullName: 'synthetic/repository',
    baseSha,
    baseTreeSha: baseTree,
    candidateTreeSha: changedTree,
    title: 'Scoped source change',
    body: 'Public source change.',
    files: [
      {
        path: 'src/auth.ts',
        mode: '100644',
        baseBlobSha: gitBlobSha(original),
        contentBase64: changed.toString('base64'),
        sha256: createHash('sha256').update(changed).digest('hex'),
      },
    ],
  };
}
class TestJournal implements PublisherJournal {
  row: PublisherRecord | null = null;
  writes: PublisherRecord[] = [];
  async ready() {}
  async begin(input: PublisherRecord) {
    if (this.row) {
      if (this.row.manifestSha256 !== input.manifestSha256)
        throw new PublisherError('publisher_submission_conflict');
      return { owned: false, record: structuredClone(this.row) };
    }
    this.row = structuredClone(input);
    this.writes.push(structuredClone(input));
    return { owned: true, record: structuredClone(input) };
  }
  async advance(previous: PublisherRecord, next: PublisherRecord) {
    publisherAdvance(previous, next);
    expect(this.row).toEqual(previous);
    this.row = structuredClone(next);
    this.writes.push(structuredClone(next));
  }
}
function fixture(
  options: {
    failDraft?: boolean;
    stale?: boolean;
    signature?: boolean;
    actor?: boolean;
    wrongTree?: boolean;
    deleteFile?: boolean;
    tamperHead?: boolean;
    tamperActor?: boolean;
  } = {},
) {
  const targetEntries = options.deleteFile ? [] : changedEntries;
  const targetTree = publisherTree(targetEntries);
  const calls: { path: string; method: string; body: unknown }[] = [];
  let branch = '';
  let draft = false;
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, method, body });
    let response: unknown;
    if (path === '/app/installations/200/access_tokens')
      response = { token: `ghs_${'x'.repeat(36)}`, expires_at: '2026-10-09T13:00:00Z' };
    else if (path === '/repos/synthetic/repository') response = repository;
    else if (path.endsWith('/git/ref/heads/test'))
      response = {
        ref: 'refs/heads/test',
        object: { type: 'commit', sha: options.stale ? 'c'.repeat(40) : baseSha },
      };
    else if (path.includes('/git/ref/heads/revealfleet/publish/'))
      response = { ref: `refs/heads/${branch}`, object: { type: 'commit', sha: commitSha } };
    else if (path.endsWith(`/git/commits/${baseSha}`)) response = { tree: { sha: baseTree } };
    else if (path.endsWith(`/git/trees/${baseTree}`))
      response = { truncated: false, tree: baseEntries };
    else if (path.endsWith(`/git/trees/${targetTree}`))
      response = { truncated: false, tree: options.wrongTree ? baseEntries : targetEntries };
    else if (path.endsWith('/git/blobs')) response = { sha: gitBlobSha(changed) };
    else if (path.endsWith(`/git/blobs/${gitBlobSha(changed)}`))
      response = {
        sha: gitBlobSha(changed),
        encoding: 'base64',
        size: changed.length,
        content: changed.toString('base64'),
      };
    else if (path.endsWith('/git/trees')) response = { sha: targetTree };
    else if (path.endsWith('/git/commits')) response = { sha: commitSha };
    else if (path.endsWith(`/commits/${commitSha}`))
      response = {
        sha: commitSha,
        parents: [{ sha: baseSha }],
        author: { id: options.actor ? 999 : 103, login: identity.botLogin, type: 'Bot' },
        committer: { id: 103, login: identity.botLogin, type: 'Bot' },
        commit: {
          message: String(
            (
              calls.find((call) => call.method === 'POST' && call.path.endsWith('/git/commits'))
                ?.body as { message: string }
            )?.message,
          ),
          tree: { sha: targetTree },
          verification: {
            verified: options.signature !== false,
            reason: 'valid',
            signature: 'synthetic-signature',
            payload: 'synthetic-payload',
          },
        },
      };
    else if (path.endsWith('/git/refs')) {
      branch = String((body as { ref: string }).ref).slice('refs/heads/'.length);
      response = { ref: `refs/heads/${branch}`, object: { type: 'commit', sha: commitSha } };
    } else if (path.endsWith('/pulls')) {
      if (options.failDraft) throw new Error('Authorization: secret must never enter journal');
      draft = true;
      response = { number: 7 };
    } else if (path.endsWith('/pulls/7'))
      response = {
        number: 7,
        draft,
        state: 'open',
        user: { id: options.tamperActor ? 999 : 103, login: identity.botLogin, type: 'Bot' },
        maintainer_can_modify: false,
        title: manifest().title,
        body: manifest().body,
        head: {
          ref: branch,
          sha: options.tamperHead ? 'c'.repeat(40) : commitSha,
          repo: repository,
        },
        base: { ref: 'test', sha: baseSha, repo: repository },
      };
    else throw new Error(`unexpected synthetic request ${path}`);
    return new Response(JSON.stringify(response), { status: 200 });
  });
  const client = new GitHubAppClient(
    {
      appId: 100,
      installationId: 200,
      repositoryId: 300,
      repositoryFullName: 'synthetic/repository',
      privateKey: pem,
      role: 'publisher',
      publisher: identity,
    },
    fetchImpl as typeof fetch,
    () => Date.parse('2026-10-09T12:00:00Z'),
  );
  const journal = new TestJournal();
  const publisher = new IsolatedAppPublisher(
    client,
    journal,
    () => 0,
    () => branchId,
  );
  return { client, journal, publisher, calls, fetchImpl };
}

describe('isolated publisher', () => {
  it('checks native empty-tree identity, directory hashes and file/directory collisions', () => {
    expect(publisherTree([])).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    // Independently confirmed by native git hash-object, retained as fixed object evidence.
    expect(gitBlobSha(original)).toBe('9e2733828a0ced6bf765976dcecd496df01bfbd6');
    expect(baseTree).toBe('34a3fd6017c7410dd4de9b80b613183280408611');
    expect(() =>
      publisherTree([
        ...baseEntries,
        { path: 'src', mode: '040000', type: 'tree', sha: 'f'.repeat(40) },
      ]),
    ).toThrow('publisher_tree_hash_mismatch');
    expect(() =>
      publisherTree([
        ...baseEntries,
        { path: 'src', mode: '100644', type: 'blob', sha: gitBlobSha(original) },
      ]),
    ).toThrow('publisher_path_conflict');
    expect(() => publisherTree([...baseEntries, ...baseEntries])).toThrow('publisher_invalid_tree');
  });

  it('holds deadlines and base-blob mismatches before creating source objects', async () => {
    const f = fixture();
    let ticks = 0;
    const timed = new IsolatedAppPublisher(
      f.client,
      f.journal,
      () => (ticks++ ? 720000 : 0),
      () => branchId,
    );
    await expect(timed.publish(manifest())).rejects.toThrow('publisher_execution_timeout');
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.journal.row?.stage).toBe('held');
    const mismatch = fixture();
    const input = manifest();
    input.files[0].baseBlobSha = 'f'.repeat(40);
    await expect(mismatch.publisher.publish(input)).rejects.toThrow('publisher_base_blob_mismatch');
    expect(
      mismatch.calls.some(
        (call) => call.method === 'POST' && !call.path.endsWith('/access_tokens'),
      ),
    ).toBe(false);
  });

  it('redacts journal failures and prevents native calls when storage cannot reserve ownership', async () => {
    const f = fixture();
    vi.spyOn(f.journal, 'ready').mockRejectedValue(
      new Error('password=private database credential'),
    );
    await expect(f.publisher.publish(manifest())).rejects.toThrow('publisher_transport_failed');
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it('publishes complete verified objects to a new branch and exact draft, with credential-free stages', async () => {
    const f = fixture();
    const input = manifest();
    const pending = f.publisher.publish(input);
    input.files[0].contentBase64 = 'mutated while awaiting journal';
    const result = await pending;
    expect(result.stage).toBe('complete');
    expect(f.journal.writes.map((r) => r.stage)).toEqual([
      'prepared',
      'tree',
      'commit',
      'branch',
      'draft',
      'complete',
    ]);
    const token = f.calls.find((c) => c.path.endsWith('/access_tokens'))?.body;
    expect(token).toEqual({
      repository_ids: [300],
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    const commit = f.calls.find(
      (c) => c.method === 'POST' && c.path.endsWith('/git/commits'),
    )?.body;
    expect(Object.keys(commit as object).sort()).toEqual(['message', 'parents', 'tree']);
    expect(
      f.calls
        .filter((c) => c.method !== 'GET' && !c.path.endsWith('/access_tokens'))
        .every((c) =>
          ['/git/blobs', '/git/trees', '/git/commits', '/git/refs', '/pulls'].some((path) =>
            c.path.endsWith(path),
          ),
        ),
    ).toBe(true);
    expect(JSON.stringify(f.journal.writes)).not.toContain('ghs_');
    expect(JSON.stringify(f.journal.writes)).not.toContain(pem);
    const before = f.calls.filter((c) => c.method === 'POST').length;
    expect(await f.publisher.publish(manifest())).toEqual(result);
    expect(f.calls.filter((c) => c.method === 'POST')).toHaveLength(before);
  });
  it('supports exact deletion without uploading an invented empty blob', async () => {
    const f = fixture({ deleteFile: true });
    const input = manifest();
    const deletion = {
      ...input,
      candidateTreeSha: publisherTree([]),
      files: [{ ...input.files[0], contentBase64: null, sha256: null }],
    };
    const record = await f.publisher.publish(deletion);
    expect(record.treeSha).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    expect(f.calls.some((call) => call.method === 'POST' && call.path.endsWith('/git/blobs'))).toBe(
      false,
    );
    const tree = f.calls.find(
      (call) => call.method === 'POST' && call.path.endsWith('/git/trees'),
    )?.body;
    expect(tree).toEqual({
      base_tree: baseTree,
      tree: [{ path: 'src/auth.ts', mode: '100644', type: 'blob', sha: null }],
    });
  });
  it('denies changed draft heads on replay while preserving terminal publication evidence', async () => {
    const options = { tamperHead: false };
    const f = fixture(options);
    await f.publisher.publish(manifest());
    const posts = f.calls.filter((call) => call.method === 'POST').length;
    options.tamperHead = true;
    await expect(f.publisher.publish(manifest())).rejects.toThrow(
      'publisher_draft_verification_failed',
    );
    expect(f.journal.row?.stage).toBe('complete');
    expect(f.calls.filter((call) => call.method === 'POST')).toHaveLength(posts);
  });
  it('denies changed draft authors on replay while preserving terminal publication evidence', async () => {
    const options = { tamperActor: false };
    const f = fixture(options);
    await f.publisher.publish(manifest());
    const posts = f.calls.filter((call) => call.method === 'POST').length;
    options.tamperActor = true;
    await expect(f.publisher.publish(manifest())).rejects.toThrow(
      'publisher_draft_verification_failed',
    );
    expect(f.journal.row?.stage).toBe('complete');
    expect(f.calls.filter((call) => call.method === 'POST')).toHaveLength(posts);
  });
  it('can revalidate completed publication after a transient read failure without journal writes', async () => {
    const f = fixture();
    const completed = await f.publisher.publish(manifest());
    const writes = structuredClone(f.journal.writes);
    const posts = f.calls.filter((call) => call.method === 'POST').length;
    f.fetchImpl.mockRejectedValueOnce(new Error('synthetic read outage'));
    await expect(f.publisher.publish(manifest())).rejects.toThrow('publisher_transport_failed');
    expect(f.journal.row).toEqual(completed);
    expect(f.journal.writes).toEqual(writes);
    expect(await f.publisher.publish(manifest())).toEqual(completed);
    expect(f.journal.writes).toEqual(writes);
    expect(f.calls.filter((call) => call.method === 'POST')).toHaveLength(posts);
  });
  it.each([{ stale: true }, { signature: false }, { actor: true }, { wrongTree: true }])(
    'holds failed exact-object evidence before branch publication: %j',
    async (options) => {
      const f = fixture(options);
      await expect(f.publisher.publish(manifest())).rejects.toThrow(/publisher_/);
      expect(f.journal.row?.stage).toBe('held');
      expect(f.calls.some((c) => c.method === 'POST' && c.path.endsWith('/git/refs'))).toBe(false);
    },
  );
  it('records partial publication, redacts raw failures, and never repeats unknown draft creation', async () => {
    const f = fixture({ failDraft: true });
    await expect(f.publisher.publish(manifest())).rejects.toThrow('publisher_transport_failed');
    expect(f.journal.row).toMatchObject({ stage: 'held', commitSha, treeSha: changedTree });
    expect(JSON.stringify(f.journal.row)).not.toContain('Authorization');
    const count = f.calls.length;
    await expect(f.publisher.publish(manifest())).rejects.toThrow('publisher_transport_failed');
    expect(f.calls).toHaveLength(count);
  });
  it('rejects active crash state and conflicting reuse without repeating external effects', async () => {
    const f = fixture();
    await f.publisher.publish(manifest());
    if (!f.journal.row) throw new Error('missing fixture');
    f.journal.row = {
      ...f.journal.row,
      stage: 'prepared',
      treeSha: undefined,
      commitSha: undefined,
      pullRequest: undefined,
    };
    const count = f.calls.length;
    await expect(f.publisher.publish(manifest())).rejects.toThrow(
      'publisher_submission_in_progress',
    );
    await expect(
      f.publisher.publish({ ...manifest(), title: 'different payload' }),
    ).rejects.toThrow('publisher_submission_conflict');
    expect(f.calls).toHaveLength(count);
  });
  it('rejects immutable input corruption, traversal and arbitrary extra fields before journal/API work', async () => {
    for (const input of [
      { ...manifest(), branch: 'main' },
      { ...manifest(), title: 'invalid\ud800' },
      { ...manifest(), body: 'invalid\udfff' },
      { ...manifest(), files: [{ ...manifest().files[0], path: '../private' }] },
      { ...manifest(), files: [{ ...manifest().files[0], path: 'src/invalid\ud800.ts' }] },
      { ...manifest(), files: [{ ...manifest().files[0], sha256: '0'.repeat(64) }] },
    ]) {
      const f = fixture();
      await expect(f.publisher.publish(input)).rejects.toThrow(/publisher_/);
      expect(f.fetchImpl).not.toHaveBeenCalled();
      expect(f.journal.row).toBeNull();
    }
    const parsed = parsePublisherManifest(manifest());
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.files[0])).toBe(true);
  });
  it('denies privileged methods and forbidden endpoint/body requests before minting any token', async () => {
    const f = fixture();
    expect(() => f.client.createReviewerAuthenticationToken()).toThrow('reviewer_role_required');
    await expect(
      f.client.getFreshMergeCandidate({
        pullNumber: 7,
        expectedHeadSha: commitSha,
        expectedBaseSha: baseSha,
        expectedHeadRepositoryId: 300,
        expectedHeadRepositoryFullName: 'synthetic/repository',
      }),
    ).rejects.toThrow('publisher_operation_denied');
    const transport = f.client as unknown as {
      request: (url: URL, options: { method: string; body?: unknown }) => Promise<unknown>;
    };
    for (const [path, method, body] of [
      ['pulls/7/merge', 'PUT', {}],
      ['git/refs/heads/main', 'PATCH', { sha: commitSha, force: true }],
      ['pulls/7/reviews', 'POST', {}],
      ['check-runs', 'POST', {}],
      ['actions/workflows/1/dispatches', 'POST', {}],
      [
        'git/commits',
        'POST',
        { tree: changedTree, parents: [baseSha], message: 'custom', author: { name: 'human' } },
      ],
      [
        'git/trees',
        'POST',
        {
          base_tree: baseTree,
          tree: [{ path: '../private', type: 'blob', mode: '100644', sha: commitSha }],
        },
      ],
    ] as const)
      await expect(
        transport.request(new URL(`https://api.github.com/repos/synthetic/repository/${path}`), {
          method,
          body,
        }),
      ).rejects.toThrow('publisher_operation_denied');
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });
  it('rejects omitted or invented candidate/base index facts before uploading source objects', async () => {
    for (const field of ['candidateTreeSha', 'baseTreeSha'] as const) {
      const f = fixture();
      await expect(f.publisher.publish({ ...manifest(), [field]: 'f'.repeat(40) })).rejects.toThrow(
        'publisher_tree_hash_mismatch',
      );
      expect(
        f.calls.some((call) => call.method === 'POST' && !call.path.endsWith('/access_tokens')),
      ).toBe(false);
    }
  });
  it('denies every next external effect after runtime authority is lost', async () => {
    const f = fixture();
    let calls = 0;
    const publisher = new IsolatedAppPublisher(
      f.client,
      f.journal,
      () => 0,
      () => branchId,
      async () => {
        if (++calls === 5) throw new Error('lost exclusive database session');
      },
    );
    await expect(publisher.publish(manifest())).rejects.toThrow('publisher_transport_failed');
    expect(
      f.calls.some((call) => call.method === 'POST' && !call.path.endsWith('/access_tokens')),
    ).toBe(false);
    expect(f.journal.row?.stage).toBe('held');
  });
  it('rejects shared App identity before accepting signer material and denies foreign role publishing', async () => {
    expect(
      () =>
        new GitHubAppClient({
          appId: 100,
          installationId: 200,
          repositoryId: 300,
          repositoryFullName: 'synthetic/repository',
          privateKey: 'not a key',
          role: 'publisher',
          publisher: { ...identity, reviewerAppId: 100 },
        }),
    ).toThrow('invalid_publisher_identity');
    expect(installationPermissions(false, 'publisher')).toEqual({
      contents: 'write',
      pull_requests: 'write',
    });
    expect(
      publisherApiOperation('git/refs', 'POST', { ref: 'refs/heads/main', sha: commitSha }, 'test'),
    ).toBe(false);
    expect(publisherErrorCode(new Error('token: private'))).toBe('publisher_transport_failed');
  });
});

describe('native Git tree integrity', () => {
  it('matches native Unicode/prefix ordering and nested deletion with preserved empty directories', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'revealfleet-publisher-tree-'));
    try {
      mkdirSync(join(directory, 'objects'));
      mkdirSync(join(directory, 'refs'));
      writeFileSync(join(directory, 'HEAD'), 'ref: refs/heads/test\n');
      // Stream stdin without blocking Node's event loop; keep process/output bounds.
      const git = (command: string, input: Buffer) =>
        new Promise<string>((resolve, reject) => {
          const child = execFile(
            'git',
            [
              `--git-dir=${directory}`,
              command,
              ...(command === 'mktree' ? ['--missing', '-z'] : ['--stdin']),
            ],
            { timeout: 15000, maxBuffer: 65536, encoding: 'utf8' },
            (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
          );
          child.stdin?.on('error', reject);
          child.stdin?.end(input);
        });
      const bytes = Buffer.from('synthetic bytes\n');
      const blob = await git('hash-object', bytes);
      expect(gitBlobSha(bytes)).toBe(blob);
      const tree = (entries: Array<[string, string, string, string]>) =>
        git(
          'mktree',
          Buffer.from(
            entries.map(([mode, type, sha, name]) => `${mode} ${type} ${sha}\t${name}\0`).join(''),
          ),
        );
      const empty = await tree([]);
      const nested = await tree([['100755', 'blob', blob, '葉.ts']]);
      const prefix = await tree([['040000', 'tree', nested, 'nested']]);
      const root = await tree([
        ['100644', 'blob', blob, 'é.ts'],
        ['040000', 'tree', empty, 'empty'],
        ['040000', 'tree', prefix, 'a'],
        ['100644', 'blob', blob, 'a.c'],
      ]);
      const entries: GitTreeEntry[] = [
        { path: 'é.ts', mode: '100644', type: 'blob', sha: blob },
        { path: 'a/nested/葉.ts', mode: '100755', type: 'blob', sha: blob },
        { path: 'a.c', mode: '100644', type: 'blob', sha: blob },
        { path: 'empty', mode: '040000', type: 'tree', sha: empty },
        { path: 'a', mode: '040000', type: 'tree', sha: prefix },
        { path: 'a/nested', mode: '040000', type: 'tree', sha: nested },
      ];
      expect(publisherTree(entries)).toBe(root);
      // Deleting the final nested leaf removes its implicit directories, while unrelated empty trees survive.
      const retained = entries
        .filter((entry) => !entry.path.startsWith('a/'))
        .filter((entry) => entry.path !== 'a');
      expect(publisherTree(retained)).toBe(
        await tree([
          ['040000', 'tree', empty, 'empty'],
          ['100644', 'blob', blob, 'é.ts'],
          ['100644', 'blob', blob, 'a.c'],
        ]),
      );
      expect(() =>
        publisherTree(
          entries.map((entry) => (entry.path === 'a/nested' ? { ...entry, sha: empty } : entry)),
        ),
      ).toThrow('publisher_tree_hash_mismatch');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('durable publisher journal', () => {
  const prepared: PublisherRecord = {
    submissionKey: 'd'.repeat(64),
    manifestSha256: 'e'.repeat(64),
    branch: `revealfleet/publish/${branchId}`,
    stage: 'prepared',
  };
  it.each([
    { ...prepared, treeSha: changedTree },
    { ...prepared, stage: 'tree', treeSha: changedTree, commitSha },
    { ...prepared, stage: 'commit', treeSha: changedTree, commitSha, pullRequest: 7 },
    { ...prepared, stage: 'branch', treeSha: changedTree, commitSha, pullRequest: 7 },
    { ...prepared, stage: 'held' },
    { ...prepared, stage: 'held', errorCode: 'publisher_transport_failed', commitSha },
    {
      ...prepared,
      stage: 'held',
      errorCode: 'publisher_transport_failed',
      treeSha: changedTree,
      pullRequest: 7,
    },
  ])('rejects future or disconnected stage facts: %j', (record) => {
    expect(() => validatePublisherRecord(record)).toThrow('publisher_invalid_journal');
  });
  it('makes terminal states absorbing and prevents a hold from inventing publication facts', () => {
    const complete: PublisherRecord = {
      ...prepared,
      stage: 'complete',
      treeSha: changedTree,
      commitSha,
      pullRequest: 7,
    };
    const held: PublisherRecord = {
      ...complete,
      stage: 'held',
      errorCode: 'publisher_transport_failed',
    };
    expect(() => publisherAdvance(complete, held)).toThrow('publisher_journal_conflict');
    expect(() => publisherAdvance(held, complete)).toThrow('publisher_journal_conflict');
    expect(() => publisherAdvance(prepared, held)).toThrow('publisher_journal_conflict');
    expect(() =>
      publisherAdvance(prepared, {
        ...prepared,
        stage: 'held',
        errorCode: 'publisher_transport_failed',
      }),
    ).not.toThrow();
  });
  let client: PGlite;
  let db: ReviewControllerDatabase;
  beforeAll(async () => {
    client = new PGlite();
    await client.exec(
      await readFile(
        new URL('../migrations/0003_review_controller_publisher_journal.sql', import.meta.url),
        'utf8',
      ),
    );
    db = drizzle(client, { schema: reviewControllerSchema }) as unknown as ReviewControllerDatabase;
  });
  afterAll(async () => {
    await client?.close();
  });
  it('atomically reserves ownership and persists each CAS independently, including absorbing holds', async () => {
    const first = new PostgresPublisherJournal(db),
      second = new PostgresPublisherJournal(db);
    await first.ready();
    const initial: PublisherRecord = {
      submissionKey: 'a'.repeat(64),
      manifestSha256: 'b'.repeat(64),
      branch: `revealfleet/publish/${branchId}`,
      stage: 'prepared',
    };
    const claims = await Promise.all([
      first.begin(initial),
      second.begin({
        ...initial,
        branch: 'revealfleet/publish/22345678-1234-4123-8123-123456789abc',
      }),
    ]);
    expect(claims.filter((c) => c.owned)).toHaveLength(1);
    expect(claims[0].record.branch).toBe(claims[1].record.branch);
    const held = {
      ...claims[0].record,
      stage: 'held' as const,
      errorCode: 'publisher_transport_failed',
    };
    await first.advance(claims[0].record, held);
    expect((await second.begin(initial)).record).toEqual(held);
    await expect(
      second.advance(claims[0].record, {
        ...claims[0].record,
        stage: 'tree',
        treeSha: changedTree,
      }),
    ).rejects.toThrow('publisher_journal_conflict');
    await expect(first.begin({ ...initial, manifestSha256: 'c'.repeat(64) })).rejects.toThrow(
      'publisher_submission_conflict',
    );
    await expect(
      client.query(
        'UPDATE review_controller_publisher_journal SET state = state || \'{"apiKey":"must-not-retain"}\'::jsonb',
      ),
    ).rejects.toThrow('publisher_journal_conflict');
  });
  it('enforces monotonic facts and immutable terminals for direct database writers', async () => {
    const journal = new PostgresPublisherJournal(db);
    await journal.begin(prepared);
    const update = (record: PublisherRecord) =>
      client.query(
        'UPDATE review_controller_publisher_journal SET stage = $1, state = $2::jsonb WHERE submission_key = $3',
        [record.stage, JSON.stringify(record), prepared.submissionKey],
      );
    await expect(
      update({ ...prepared, stage: 'complete', treeSha: changedTree, commitSha, pullRequest: 7 }),
    ).rejects.toThrow('publisher_journal_conflict');
    await expect(
      update({
        ...prepared,
        stage: 'held',
        treeSha: changedTree,
        errorCode: 'publisher_transport_failed',
      }),
    ).rejects.toThrow('publisher_journal_conflict');
    await expect(
      update({ ...prepared, stage: 'tree', treeSha: changedTree, commitSha }),
    ).rejects.toThrow('publisher_stage_facts');
    let record = { ...prepared, stage: 'tree' as const, treeSha: changedTree } as PublisherRecord;
    await update(record);
    await expect(
      update({ ...record, stage: 'commit', commitSha, treeSha: baseTree }),
    ).rejects.toThrow('publisher_journal_conflict');
    for (const stage of ['commit', 'branch', 'draft', 'complete'] as const) {
      record = {
        ...record,
        stage,
        commitSha,
        ...(stage === 'draft' || stage === 'complete' ? { pullRequest: 7 } : {}),
      };
      await update(record);
    }
    await expect(
      update({ ...record, stage: 'held', errorCode: 'publisher_transport_failed' }),
    ).rejects.toThrow('publisher_journal_conflict');
    await expect(update(record)).rejects.toThrow('publisher_journal_conflict');
    await expect(
      client.query('DELETE FROM review_controller_publisher_journal WHERE submission_key = $1', [
        prepared.submissionKey,
      ]),
    ).rejects.toThrow('publisher_journal_conflict');
    expect((await journal.begin(prepared)).record).toEqual(record);
  });
});
