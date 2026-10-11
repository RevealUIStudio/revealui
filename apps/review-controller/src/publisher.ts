import { randomUUID } from 'node:crypto';
import type { GitHubAppClient, GitTreeEntry } from './github-app.js';
import { publisherBranch } from './github-app-policy.js';
import {
  type PublisherJournal,
  type PublisherRecord,
  validatePublisherRecord,
} from './publisher-journal.js';
import {
  gitBlobSha,
  PublisherError,
  parsePublisherManifest,
  publisherDigest,
  publisherFail,
  publisherTree,
} from './publisher-manifest.js';

type PublisherClient = Pick<
  GitHubAppClient,
  | 'publisherConfiguration'
  | 'getRepositoryIdentity'
  | 'getPublisherRef'
  | 'getCommitTree'
  | 'getTree'
  | 'createPublisherBlob'
  | 'createPublisherTree'
  | 'createPublisherCommit'
  | 'getPublisherCommit'
  | 'createPublisherBranch'
  | 'createPublisherDraft'
  | 'getPullRequest'
>;

/** Only closed local codes enter journal evidence, never API headers or arbitrary exception prose. */
export function publisherErrorCode(error: unknown): string {
  const codes = new Set([
    'publisher_invalid_ref',
    'publisher_empty_change',
    'publisher_invalid_manifest',
    'publisher_invalid_file',
    'publisher_invalid_delete',
    'publisher_blob_limit',
    'publisher_blob_hash_mismatch',
    'publisher_path_conflict',
    'publisher_invalid_tree',
    'publisher_tree_hash_mismatch',
    'publisher_invalid_journal',
    'publisher_journal_conflict',
    'publisher_submission_conflict',
    'publisher_submission_in_progress',
    'publisher_stale_base',
    'publisher_base_blob_mismatch',
    'publisher_repository_changed',
    'publisher_commit_verification_failed',
    'publisher_invalid_ref_response',
    'publisher_invalid_tree_response',
    'publisher_invalid_commit_response',
    'publisher_invalid_draft_response',
    'publisher_draft_verification_failed',
    'publisher_ref_changed',
    'publisher_execution_timeout',
    'publisher_operation_denied',
    'publisher_execution_interrupted',
  ]);
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  return typeof code === 'string' && codes.has(code) ? code : 'publisher_transport_failed';
}

/** Publication core only. No intake endpoint, principal inference or credential/bootstrap fallback. */
export class IsolatedAppPublisher {
  constructor(
    private readonly client: PublisherClient,
    private readonly journal: PublisherJournal,
    private readonly now: () => number = Date.now,
    private readonly nonce: () => string = randomUUID,
    private readonly assertAuthority: () => Promise<void> = async () => {
      // Pure library callers have no runtime lease; the executable supplies it.
    },
  ) {}

  async publish(input: unknown): Promise<PublisherRecord> {
    try {
      return await this.publishInternal(input);
    } catch (error) {
      throw new PublisherError(publisherErrorCode(error));
    }
  }

  private async publishInternal(input: unknown): Promise<PublisherRecord> {
    const manifest = parsePublisherManifest(input);
    const scope = this.client.publisherConfiguration;
    if (
      manifest.repositoryId !== scope.repositoryId ||
      manifest.repositoryFullName !== scope.repositoryFullName
    )
      publisherFail('publisher_repository_changed');
    const manifestSha256 = publisherDigest({ manifest, scope });
    const submissionKey = publisherDigest({
      appId: scope.appId,
      repositoryId: scope.repositoryId,
      submissionId: manifest.submissionId,
    });
    const branch = `revealfleet/publish/${this.nonce()}`;
    if (!publisherBranch(branch)) publisherFail('publisher_invalid_ref');
    await this.journal.ready();
    const begun = await this.journal.begin({
      submissionKey,
      manifestSha256,
      branch,
      stage: 'prepared',
    });
    let record = validatePublisherRecord(begun.record);
    if (record.submissionKey !== submissionKey || record.manifestSha256 !== manifestSha256)
      publisherFail('publisher_submission_conflict');
    if (!begun.owned && record.stage !== 'complete')
      publisherFail(
        record.stage === 'held'
          ? (record.errorCode ?? 'publisher_submission_held')
          : 'publisher_submission_in_progress',
      );
    const deadline = this.now() + 12 * 60_000;
    const checkDeadline = () => {
      if (this.now() >= deadline) publisherFail('publisher_execution_timeout');
    };
    const call = async <T>(operation: () => Promise<T>) => {
      checkDeadline();
      await this.assertAuthority();
      checkDeadline();
      const value = await operation();
      checkDeadline();
      return value;
    };
    const advance = async (facts: Partial<PublisherRecord>, stage: PublisherRecord['stage']) => {
      const next = { ...record, ...facts, stage };
      await this.journal.advance(record, next);
      record = next;
    };
    const verify = async () => {
      const { commitSha, pullRequest } = record;
      if (!(commitSha && pullRequest)) publisherFail('publisher_invalid_journal');
      if (record.treeSha !== manifest.candidateTreeSha)
        publisherFail('publisher_tree_hash_mismatch');
      const commit = await call(() => this.client.getPublisherCommit(commitSha));
      if (
        commit.sha !== record.commitSha ||
        commit.tree !== record.treeSha ||
        commit.parent !== manifest.baseSha ||
        commit.message !== `revealfleet publication ${manifestSha256}`
      )
        publisherFail('publisher_commit_verification_failed');
      if ((await call(() => this.client.getPublisherRef(record.branch))) !== record.commitSha)
        publisherFail('publisher_ref_changed');
      const pr = await call(() => this.client.getPullRequest(pullRequest));
      const object = (value: unknown): value is Record<string, unknown> =>
        value !== null && typeof value === 'object' && !Array.isArray(value);
      if (
        pr.number !== record.pullRequest ||
        pr.draft !== true ||
        pr.state !== 'open' ||
        !object(pr.user) ||
        pr.user.id !== scope.botId ||
        pr.user.login !== scope.botLogin ||
        pr.user.type !== 'Bot' ||
        pr.maintainer_can_modify !== false ||
        !object(pr.head) ||
        !object(pr.base) ||
        !object(pr.head.repo) ||
        !object(pr.base.repo) ||
        pr.head.repo.id !== scope.repositoryId ||
        pr.head.repo.full_name !== scope.repositoryFullName ||
        pr.base.repo.id !== scope.repositoryId ||
        pr.base.repo.full_name !== scope.repositoryFullName ||
        pr.head.sha !== record.commitSha ||
        pr.head.ref !== record.branch ||
        pr.base.sha !== manifest.baseSha ||
        pr.base.ref !== scope.baseBranch ||
        pr.title !== manifest.title ||
        pr.body !== manifest.body
      )
        publisherFail('publisher_draft_verification_failed');
      if ((await call(() => this.client.getPublisherRef(scope.baseBranch))) !== manifest.baseSha)
        publisherFail('publisher_stale_base');
    };
    try {
      if (!begun.owned) {
        await verify();
        return structuredClone(record);
      }
      const repository = await call(() => this.client.getRepositoryIdentity());
      if (repository.id !== scope.repositoryId || repository.fullName !== scope.repositoryFullName)
        publisherFail('publisher_repository_changed');
      if ((await call(() => this.client.getPublisherRef(scope.baseBranch))) !== manifest.baseSha)
        publisherFail('publisher_stale_base');
      const baseTree = await call(() => this.client.getCommitTree(manifest.baseSha));
      if (baseTree !== manifest.baseTreeSha) publisherFail('publisher_tree_hash_mismatch');
      const base = await call(() => this.client.getTree(baseTree));
      if (base.length > 20_000 || publisherTree(base) !== baseTree)
        publisherFail('publisher_tree_hash_mismatch');
      const baseFiles = new Map(base.map((entry) => [entry.path, entry]));
      const changed = new Map<string, GitTreeEntry>();
      for (const file of manifest.files) {
        const original = baseFiles.get(file.path);
        if (
          file.baseBlobSha === null
            ? Boolean(original)
            : !original ||
              original.sha !== file.baseBlobSha ||
              original.type !== 'blob' ||
              !['100644', '100755'].includes(original.mode)
        )
          publisherFail('publisher_base_blob_mismatch');
        if (file.contentBase64 !== null)
          changed.set(file.path, {
            path: file.path,
            mode: file.mode,
            type: 'blob',
            sha: gitBlobSha(Buffer.from(file.contentBase64, 'base64')),
          });
      }
      const paths = new Set(manifest.files.map((file) => file.path));
      const expected = base.filter(
        (entry) =>
          !(
            paths.has(entry.path) ||
            (entry.type === 'tree' &&
              manifest.files.some((file) => file.path.startsWith(`${entry.path}/`)))
          ),
      );
      expected.push(...changed.values());
      const expectedTree = publisherTree(expected);
      if (expectedTree !== manifest.candidateTreeSha) publisherFail('publisher_tree_hash_mismatch');
      if (expectedTree === baseTree) publisherFail('publisher_empty_change');
      const entries: { path: string; mode: '100644' | '100755'; sha: string | null }[] = [];
      for (const file of manifest.files) {
        const sha =
          file.contentBase64 === null
            ? null
            : await call(() => this.client.createPublisherBlob(file.contentBase64 ?? ''));
        if (sha !== null && sha !== changed.get(file.path)?.sha)
          publisherFail('publisher_blob_hash_mismatch');
        entries.push({ path: file.path, mode: file.mode, sha });
      }
      const treeSha = await call(() => this.client.createPublisherTree(baseTree, entries));
      if (
        treeSha !== expectedTree ||
        publisherTree(await call(() => this.client.getTree(treeSha))) !== expectedTree
      )
        publisherFail('publisher_tree_hash_mismatch');
      await advance({ treeSha }, 'tree');
      const commitSha = await call(() =>
        this.client.createPublisherCommit(treeSha, manifest.baseSha, manifestSha256),
      );
      await advance({ commitSha }, 'commit');
      const commit = await call(() => this.client.getPublisherCommit(commitSha));
      if (
        commit.sha !== commitSha ||
        commit.tree !== treeSha ||
        commit.parent !== manifest.baseSha ||
        commit.message !== `revealfleet publication ${manifestSha256}`
      )
        publisherFail('publisher_commit_verification_failed');
      if ((await call(() => this.client.getPublisherRef(scope.baseBranch))) !== manifest.baseSha)
        publisherFail('publisher_stale_base');
      await call(() => this.client.createPublisherBranch(record.branch, commitSha));
      await advance({}, 'branch');
      if ((await call(() => this.client.getPublisherRef(record.branch))) !== commitSha)
        publisherFail('publisher_ref_changed');
      const pullRequest = await call(() =>
        this.client.createPublisherDraft(record.branch, manifest.title, manifest.body),
      );
      await advance({ pullRequest }, 'draft');
      await verify();
      await advance({}, 'complete');
      return structuredClone(record);
    } catch (error) {
      const errorCode = publisherErrorCode(error);
      // Stages are separately committed. Unknown external effects hold all replay;
      // do not retry branch/PR creation or erase the recorded publication facts.
      // Completed publication is historical evidence, not current admission.
      // Readback still fails closed, but cannot rewrite a terminal record or
      // turn an unavailable read into a permanently unrecoverable publication.
      if (begun.owned) await advance({ errorCode }, 'held');
      throw new PublisherError(errorCode);
    }
  }
}
