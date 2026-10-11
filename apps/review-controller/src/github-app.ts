import { createHash, createPrivateKey, createSign } from 'node:crypto';
import {
  hasCompleteReviewWorkflowAttempt,
  isSupportedReviewHeadRepository,
  MAX_REVIEW_WORKFLOW_ATTEMPTS,
  parseReviewCiContextLog,
  parseReviewCodeqlContextLog,
  parseReviewReceiptEnvelope,
  type ReviewWorkflowRun,
  reviewWorkflowContextStep,
  validReviewHeadRepositories,
} from '@revealui/security/review-receipt';
import {
  installationPermissions,
  type PublisherIdentity,
  publisherApiOperation,
  publisherBranch,
} from './github-app-policy.js';
import { gitBlobSha, publisherControl, publisherPath, publisherSha } from './publisher-manifest.js';
import { MAX_REVIEW_BLOB_BYTES, MAX_REVIEW_FILES } from './review-limits.js';

const GITHUB_API = 'https://api.github.com';
// Documented workflow-step log API version; shared by all App API operations.
const API_VERSION = '2026-03-10';
export const GITHUB_REQUEST_TIMEOUT_MS = 30_000;
export const GITHUB_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const GITHUB_TOKEN_MAX_RESPONSE_BYTES = 64 * 1024;
export const GITHUB_STEP_LOG_MAX_BYTES = 64 * 1024;
const MAX_PAGES = 30;

/** Installation tokens are opaque bearer values; do not inspect prefix, length or JWT claims. */
export function isGitHubInstallationToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~+/-]+=*(?![\s\S])/.test(value);
}

function normalizeAppPrivateKey(value: string): string {
  const pem = value.replace(/\\n/g, '\n').trim();
  if (pem.includes('\n')) return pem;

  // Secret editors can collapse PEM line breaks into spaces. Restore only a
  // complete, recognized private-key envelope; crypto still validates the key.
  const label = (['RSA PRIVATE KEY', 'PRIVATE KEY'] as const).find((candidate) =>
    pem.startsWith(`-----BEGIN ${candidate}-----`),
  );
  if (!label) return pem;
  const begin = `-----BEGIN ${label}-----`;
  const end = `-----END ${label}-----`;
  if (!pem.endsWith(end)) return pem;
  const body = pem.slice(begin.length, -end.length).trim();
  if (!/^[A-Za-z0-9+/=\s]+$/.test(body)) return pem;
  return `${begin}\n${body.replace(/\s+/g, '')}\n${end}`;
}

export interface GitHubAppConfig {
  appId: number;
  installationId: number;
  repositoryId: number;
  repositoryFullName: string;
  privateKey: string;
  allowedHeadRepositories?: readonly { id: number; fullName: string }[];
  receiptEvaluationEnabled?: boolean;
  codeqlEvidenceEnabled?: boolean;
  role?: 'controller' | 'reviewer' | 'publisher';
  publisher?: PublisherIdentity;
}

export interface PullRequestFile {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  previous_filename?: string;
  sha: string | null;
  additions: number;
  deletions: number;
  changes: number;
}

export interface GitTreeEntry {
  path: string;
  mode: '040000' | '100644' | '100755' | '120000' | '160000';
  type: 'tree' | 'blob' | 'commit';
  sha: string;
  size?: number;
}

export interface GitHubCheckRun {
  id: number;
  check_suite: { id: number };
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  completed_at: string | null;
  external_id?: string | null;
  app: { id: number; slug: string };
  outputSummarySha256?: string;
}

export interface ReceiptCheckRunResult {
  id: number;
  name: 'RevealUI Receipt';
  head_sha: string;
  status: 'completed';
  conclusion: 'success' | 'failure';
  external_id: string;
}

export interface GitHubBlob {
  sha: string;
  size: number;
  content: string;
  encoding: 'base64';
}

export interface GitHubPullRequestReviewComment {
  id: number;
  pull_request_review_id: number;
  path: string;
  line: number | null;
  commit_id: string;
  body: string;
  user: { id: number; login: string; type: string };
}

export class GitHubAppError extends Error {
  constructor(
    readonly code: string,
    readonly retryAt?: number,
  ) {
    super(code);
    this.name = 'GitHubAppError';
  }
}

export class GitHubAppClient {
  private readonly key;
  private cachedToken?: { value: string; expiresAt: number };
  private tokenPromise?: Promise<string>;
  private rateLimitedUntil = 0;

  constructor(
    private readonly config: GitHubAppConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    if (config.role && !['controller', 'reviewer', 'publisher'].includes(config.role))
      throw new GitHubAppError('invalid_app_role');
    if (config.role === 'publisher') {
      const identity = config.publisher;
      if (
        !(
          identity &&
          [identity.controllerAppId, identity.reviewerAppId, identity.botId].every(
            (id) => Number.isSafeInteger(id) && id > 0,
          )
        ) ||
        new Set([config.appId, identity.controllerAppId, identity.reviewerAppId]).size !== 3 ||
        !/^[A-Za-z0-9-]+\[bot\]$/.test(identity.botLogin) ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(identity.baseBranch) ||
        config.allowedHeadRepositories?.length ||
        config.receiptEvaluationEnabled ||
        config.codeqlEvidenceEnabled
      )
        throw new GitHubAppError('invalid_publisher_identity');
    } else if (config.publisher) throw new GitHubAppError('invalid_publisher_identity');
    this.config = Object.freeze({
      ...config,
      ...(config.publisher ? { publisher: Object.freeze({ ...config.publisher }) } : {}),
    });
    if (
      !(
        validReviewHeadRepositories(config.allowedHeadRepositories ?? []) &&
        Number.isSafeInteger(config.appId)
      ) ||
      config.appId <= 0 ||
      !Number.isSafeInteger(config.installationId) ||
      config.installationId <= 0 ||
      !Number.isSafeInteger(config.repositoryId) ||
      config.repositoryId <= 0 ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repositoryFullName)
    )
      throw new Error('invalid GitHub App configuration');
    try {
      this.key = createPrivateKey(normalizeAppPrivateKey(config.privateKey));
    } catch {
      throw new Error('invalid GitHub App private key');
    }
    if (this.key.asymmetricKeyType !== 'rsa') throw new Error('GitHub App key must be RSA');
  }

  isOwnReceiptCheckRun(value: unknown): boolean {
    return (
      isRecord(value) &&
      value.name === 'RevealUI Receipt' &&
      isRecord(value.app) &&
      value.app.id === this.config.appId
    );
  }

  createReviewerAuthenticationToken(): string {
    if (this.config.role !== 'reviewer') throw new GitHubAppError('reviewer_role_required');
    return createAppJwt(this.config.appId, this.key, Math.floor(this.now() / 1000));
  }

  get repositoryId(): number {
    return this.config.repositoryId;
  }

  get publisherConfiguration() {
    this.assertPublisher();
    return Object.freeze({
      ...this.publisherIdentity(),
      appId: this.config.appId,
      repositoryId: this.config.repositoryId,
      repositoryFullName: this.config.repositoryFullName,
    });
  }

  private assertPublisher(): void {
    if (this.config.role !== 'publisher') throw new GitHubAppError('publisher_role_required');
  }

  private publisherIdentity(): PublisherIdentity {
    this.assertPublisher();
    if (!this.config.publisher) throw new GitHubAppError('invalid_publisher_identity');
    return this.config.publisher;
  }

  async getPublisherRef(branch: string): Promise<string> {
    this.assertPublisher();
    if (branch !== this.publisherIdentity().baseBranch && !publisherBranch(branch))
      throw new GitHubAppError('publisher_invalid_ref');
    const result = await this.getJson(
      `/repos/${this.config.repositoryFullName}/git/ref/heads/${branch}`,
    );
    if (
      !isRecord(result) ||
      result.ref !== `refs/heads/${branch}` ||
      !isRecord(result.object) ||
      result.object.type !== 'commit' ||
      !publisherSha(result.object.sha)
    )
      throw new GitHubAppError('publisher_invalid_ref_response');
    return result.object.sha;
  }

  async createPublisherBlob(contentBase64: string): Promise<string> {
    this.assertPublisher();
    if (
      typeof contentBase64 !== 'string' ||
      contentBase64.length > Math.ceil(MAX_REVIEW_BLOB_BYTES / 3) * 4
    )
      throw new GitHubAppError('publisher_blob_limit');
    const bytes = Buffer.from(contentBase64, 'base64');
    if (bytes.toString('base64') !== contentBase64 || bytes.length > MAX_REVIEW_BLOB_BYTES)
      throw new GitHubAppError('publisher_blob_limit');
    const result = await this.postJson(`/repos/${this.config.repositoryFullName}/git/blobs`, {
      content: contentBase64,
      encoding: 'base64',
    });
    if (!isRecord(result) || result.sha !== gitBlobSha(bytes))
      throw new GitHubAppError('publisher_blob_hash_mismatch');
    const blob = await this.getBlob(result.sha as string);
    if (
      gitBlobSha(Buffer.from(blob.content, 'base64')) !== result.sha ||
      Buffer.from(blob.content, 'base64').toString('base64') !== contentBase64
    )
      throw new GitHubAppError('publisher_blob_hash_mismatch');
    return result.sha as string;
  }

  async createPublisherTree(
    baseTree: string,
    entries: readonly { path: string; mode: '100644' | '100755'; sha: string | null }[],
  ): Promise<string> {
    this.assertPublisher();
    if (
      !(publisherSha(baseTree) && entries.length) ||
      entries.length > MAX_REVIEW_FILES ||
      entries.some(
        (entry) =>
          !(
            publisherPath(entry.path) &&
            ['100644', '100755'].includes(entry.mode) &&
            (entry.sha === null || publisherSha(entry.sha))
          ),
      )
    )
      throw new GitHubAppError('publisher_invalid_tree');
    const result = await this.postJson(`/repos/${this.config.repositoryFullName}/git/trees`, {
      base_tree: baseTree,
      tree: entries.map((entry) => ({
        path: entry.path,
        mode: entry.mode,
        type: 'blob',
        sha: entry.sha,
      })),
    });
    if (!(isRecord(result) && publisherSha(result.sha)))
      throw new GitHubAppError('publisher_invalid_tree_response');
    return result.sha;
  }

  async createPublisherCommit(
    tree: string,
    parent: string,
    manifestSha256: string,
  ): Promise<string> {
    this.assertPublisher();
    if (!(publisherSha(tree) && publisherSha(parent) && /^[a-f0-9]{64}$/.test(manifestSha256)))
      throw new GitHubAppError('publisher_invalid_commit');
    const result = await this.postJson(`/repos/${this.config.repositoryFullName}/git/commits`, {
      tree,
      parents: [parent],
      message: `revealfleet publication ${manifestSha256}`,
    });
    if (!(isRecord(result) && publisherSha(result.sha)))
      throw new GitHubAppError('publisher_invalid_commit_response');
    return result.sha;
  }

  async getPublisherCommit(
    sha: string,
  ): Promise<{ sha: string; tree: string; parent: string; message: string }> {
    this.assertPublisher();
    if (!publisherSha(sha)) throw new GitHubAppError('publisher_invalid_commit');
    const result = await this.getJson(`/repos/${this.config.repositoryFullName}/commits/${sha}`);
    const identity = this.publisherIdentity();
    if (
      !isRecord(result) ||
      result.sha !== sha ||
      !isRecord(result.commit) ||
      typeof result.commit.message !== 'string' ||
      !/^revealfleet publication [a-f0-9]{64}$/.test(result.commit.message) ||
      !isRecord(result.commit.tree) ||
      !publisherSha(result.commit.tree.sha) ||
      !Array.isArray(result.parents) ||
      result.parents.length !== 1 ||
      !isRecord(result.parents[0]) ||
      !publisherSha(result.parents[0].sha) ||
      ![result.author, result.committer].every(
        (actor) =>
          isRecord(actor) &&
          actor.id === identity.botId &&
          actor.login === identity.botLogin &&
          actor.type === 'Bot',
      ) ||
      !isRecord(result.commit.verification) ||
      result.commit.verification.verified !== true ||
      result.commit.verification.reason !== 'valid' ||
      typeof result.commit.verification.signature !== 'string' ||
      !result.commit.verification.signature ||
      typeof result.commit.verification.payload !== 'string' ||
      !result.commit.verification.payload
    )
      throw new GitHubAppError('publisher_commit_verification_failed');
    return {
      sha,
      tree: result.commit.tree.sha,
      parent: result.parents[0].sha,
      message: result.commit.message as string,
    };
  }

  async createPublisherBranch(branch: string, sha: string): Promise<void> {
    this.assertPublisher();
    if (!(publisherBranch(branch) && publisherSha(sha)))
      throw new GitHubAppError('publisher_invalid_ref');
    const result = await this.postJson(`/repos/${this.config.repositoryFullName}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha,
    });
    if (
      !isRecord(result) ||
      result.ref !== `refs/heads/${branch}` ||
      !isRecord(result.object) ||
      result.object.sha !== sha ||
      result.object.type !== 'commit'
    )
      throw new GitHubAppError('publisher_invalid_ref_response');
  }

  async createPublisherDraft(branch: string, title: string, body: string): Promise<number> {
    this.assertPublisher();
    if (
      !publisherBranch(branch) ||
      typeof title !== 'string' ||
      !title.trim() ||
      title.length > 256 ||
      publisherControl(title) ||
      typeof body !== 'string' ||
      Buffer.byteLength(body) > 4096 ||
      publisherControl(body, true)
    )
      throw new GitHubAppError('publisher_invalid_draft');
    const result = await this.postJson(`/repos/${this.config.repositoryFullName}/pulls`, {
      title,
      body,
      head: branch,
      base: this.publisherIdentity().baseBranch,
      draft: true,
      maintainer_can_modify: false,
    });
    if (!(isRecord(result) && Number.isSafeInteger(result.number)) || Number(result.number) <= 0)
      throw new GitHubAppError('publisher_invalid_draft_response');
    return Number(result.number);
  }

  /** Historical HOLD intake validates PR scope without treating current head eligibility as authority. */
  async getPullRequest(
    number: number,
    options: { historicalReviewEvidence?: true } = {},
  ): Promise<Record<string, unknown>> {
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error('invalid pull request number');
    const result = await this.getJson(`/repos/${this.config.repositoryFullName}/pulls/${number}`);
    const base = isRecord(result) && isRecord(result.base) ? result.base : null;
    const baseRepo = base && isRecord(base.repo) ? base.repo : null;
    const head = isRecord(result) && isRecord(result.head) ? result.head : null;
    const headRepo = head && isRecord(head.repo) ? head.repo : null;
    if (
      !isRecord(result) ||
      result.number !== number ||
      baseRepo?.id !== this.config.repositoryId ||
      baseRepo?.full_name !== this.config.repositoryFullName ||
      !(
        options.historicalReviewEvidence === true ||
        isSupportedReviewHeadRepository({
          repositoryId: this.config.repositoryId,
          repositoryFullName: this.config.repositoryFullName,
          headRepositoryId: headRepo?.id as number,
          headRepositoryFullName: headRepo?.full_name as string,
          allowedHeadRepositories: this.config.allowedHeadRepositories,
        })
      ) ||
      typeof head?.sha !== 'string' ||
      typeof base?.sha !== 'string'
    )
      throw new GitHubAppError('invalid_pull_request_response');
    return result;
  }

  async listOpenPullRequestNumbers(
    baseRef: string,
    options: { readyOnly?: true } = {},
  ): Promise<number[]> {
    if (!/^[A-Za-z0-9._/-]{1,128}$/.test(baseRef)) throw new Error('invalid base ref');
    const results = await this.getPaginated(
      `/repos/${this.config.repositoryFullName}/pulls?state=open&base=${encodeURIComponent(baseRef)}`,
    );
    return results.flatMap((value) => {
      const base = isRecord(value) && isRecord(value.base) ? value.base : null;
      const baseRepo = base && isRecord(base.repo) ? base.repo : null;
      const head = isRecord(value) && isRecord(value.head) ? value.head : null;
      const headRepo = head && isRecord(head.repo) ? head.repo : null;
      if (
        !(isRecord(value) && Number.isSafeInteger(value.number)) ||
        Number(value.number) <= 0 ||
        value.state !== 'open' ||
        (options.readyOnly && typeof value.draft !== 'boolean') ||
        base?.ref !== baseRef ||
        baseRepo?.id !== this.config.repositoryId ||
        !headRepo ||
        !Number.isSafeInteger(headRepo.id)
      )
        throw new GitHubAppError('invalid_pull_request_list');
      if (options.readyOnly && value.draft) return [];
      return isSupportedReviewHeadRepository({
        repositoryId: this.config.repositoryId,
        repositoryFullName: this.config.repositoryFullName,
        headRepositoryId: headRepo.id as number,
        headRepositoryFullName: headRepo.full_name as string,
        allowedHeadRepositories: this.config.allowedHeadRepositories,
      }) && baseRepo.full_name === this.config.repositoryFullName
        ? [Number(value.number)]
        : [];
    });
  }

  async listPullRequestReviews(number: number): Promise<
    Array<{
      id: number;
      commit_id: string;
      state: string;
      body: string;
      submitted_at: string | null;
      user: { id: number; login: string; type: string };
    }>
  > {
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error('invalid pull request number');
    const reviews = await this.getPaginated(
      `/repos/${this.config.repositoryFullName}/pulls/${number}/reviews`,
    );
    return reviews.map((value) => {
      if (
        !(isRecord(value) && isRecord(value.user) && Number.isSafeInteger(value.id)) ||
        typeof value.commit_id !== 'string' ||
        !/^[a-f0-9]{40,64}$/.test(value.commit_id) ||
        typeof value.state !== 'string' ||
        !(value.body === null || typeof value.body === 'string') ||
        (typeof value.body === 'string' && Buffer.byteLength(value.body, 'utf8') > 64 * 1024) ||
        !(
          value.submitted_at === null ||
          (typeof value.submitted_at === 'string' &&
            value.submitted_at.length <= 64 &&
            Number.isFinite(Date.parse(value.submitted_at)))
        ) ||
        !Number.isSafeInteger(value.user.id) ||
        typeof value.user.login !== 'string' ||
        typeof value.user.type !== 'string'
      )
        throw new GitHubAppError('invalid_pull_request_review');
      return { ...value, body: value.body ?? '' } as unknown as {
        id: number;
        commit_id: string;
        state: string;
        body: string;
        submitted_at: string | null;
        user: { id: number; login: string; type: string };
      };
    });
  }

  async submitPullRequestReview(input: {
    pullNumber: number;
    commitId: string;
    event: 'APPROVE' | 'REQUEST_CHANGES';
    body: string;
    reviewer: { id: number; login: string };
  }): Promise<number> {
    if (
      !Number.isSafeInteger(input.pullNumber) ||
      input.pullNumber <= 0 ||
      !/^[a-f0-9]{40,64}$/.test(input.commitId) ||
      Buffer.byteLength(input.body, 'utf8') > 64 * 1024
    )
      throw new Error('invalid pull request review');
    const value = await this.postJson(
      `/repos/${this.config.repositoryFullName}/pulls/${input.pullNumber}/reviews`,
      { commit_id: input.commitId, event: input.event, body: input.body },
    );
    if (
      !(isRecord(value) && isRecord(value.user) && Number.isSafeInteger(value.id)) ||
      value.commit_id !== input.commitId ||
      value.state !== (input.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED') ||
      value.user.id !== input.reviewer.id ||
      value.user.login !== input.reviewer.login ||
      value.user.type !== 'Bot'
    )
      throw new GitHubAppError('invalid_submitted_review_response');
    return Number(value.id);
  }

  async getRepositoryIdentity(): Promise<{ id: number; fullName: string }> {
    const result = await this.getJson(`/repos/${this.config.repositoryFullName}`);
    if (
      !isRecord(result) ||
      result.id !== this.config.repositoryId ||
      result.full_name !== this.config.repositoryFullName
    )
      throw new GitHubAppError('repository_identity_mismatch');
    return { id: this.config.repositoryId, fullName: this.config.repositoryFullName };
  }

  async getWorkflowIdentity(
    workflowId: number,
  ): Promise<{ id: number; path: string; state: string }> {
    if (!Number.isSafeInteger(workflowId) || workflowId <= 0)
      throw new Error('invalid workflow ID');
    if (!this.config.receiptEvaluationEnabled)
      throw new GitHubAppError('receipt_workflow_access_disabled');
    const result = await this.getJson(
      `/repos/${this.config.repositoryFullName}/actions/workflows/${workflowId}`,
    );
    if (
      !isRecord(result) ||
      result.id !== workflowId ||
      typeof result.path !== 'string' ||
      !/^\.github\/workflows\/[a-zA-Z0-9._/-]+\.ya?ml$/.test(result.path) ||
      result.path.split('/').includes('..') ||
      typeof result.state !== 'string' ||
      !['active', 'disabled_manually', 'disabled_inactivity'].includes(result.state)
    )
      throw new GitHubAppError('invalid_workflow_identity');
    return { id: workflowId, path: result.path, state: result.state };
  }

  async getFreshMergeCandidate(input: {
    pullNumber: number;
    expectedHeadSha: string;
    expectedBaseSha: string;
    expectedHeadRepositoryId: number;
    expectedHeadRepositoryFullName: string;
  }): Promise<{ mergeCommitSha: string; treeSha: string }> {
    if (this.config.role === 'publisher') throw new GitHubAppError('publisher_operation_denied');
    const pullRequest = await this.getPullRequest(input.pullNumber);
    const head = isRecord(pullRequest.head) ? pullRequest.head : null;
    const base = isRecord(pullRequest.base) ? pullRequest.base : null;
    if (
      pullRequest.state !== 'open' ||
      pullRequest.draft !== false ||
      pullRequest.mergeable !== true
    )
      throw new GitHubAppError('merge_candidate_unavailable');
    if (
      head?.sha !== input.expectedHeadSha ||
      base?.sha !== input.expectedBaseSha ||
      !isRecord(head?.repo) ||
      head.repo.id !== input.expectedHeadRepositoryId ||
      head.repo.full_name !== input.expectedHeadRepositoryFullName
    )
      throw new GitHubAppError('merge_candidate_pull_request_changed');
    if (
      typeof pullRequest.merge_commit_sha !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(pullRequest.merge_commit_sha)
    )
      throw new GitHubAppError('merge_candidate_unavailable');
    const mergeCommitSha = pullRequest.merge_commit_sha;
    const commit = await this.getJson(
      `/repos/${this.config.repositoryFullName}/git/commits/${mergeCommitSha}`,
    );
    if (
      !isRecord(commit) ||
      commit.sha !== mergeCommitSha ||
      !isRecord(commit.tree) ||
      typeof commit.tree.sha !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(commit.tree.sha) ||
      !Array.isArray(commit.parents) ||
      commit.parents.length !== 2 ||
      !isRecord(commit.parents[0]) ||
      commit.parents[0].sha !== input.expectedBaseSha ||
      !isRecord(commit.parents[1]) ||
      commit.parents[1].sha !== input.expectedHeadSha
    )
      throw new GitHubAppError('merge_candidate_unavailable');
    return { mergeCommitSha, treeSha: commit.tree.sha };
  }

  async listPullRequestFiles(number: number): Promise<PullRequestFile[]> {
    const files = await this.getPaginated(
      `/repos/${this.config.repositoryFullName}/pulls/${number}/files`,
    );
    if (files.length >= 3000) throw new GitHubAppError('pull_request_file_limit');
    return files.map((value) => {
      if (!isRecord(value)) throw new GitHubAppError('invalid_pull_request_file');
      const statuses = [
        'added',
        'removed',
        'modified',
        'renamed',
        'copied',
        'changed',
        'unchanged',
      ];
      if (
        typeof value.filename !== 'string' ||
        value.filename.length === 0 ||
        value.filename.length > 4096 ||
        typeof value.status !== 'string' ||
        !statuses.includes(value.status) ||
        !(
          value.sha === null ||
          (typeof value.sha === 'string' && /^[a-f0-9]{40,64}$/.test(value.sha))
        ) ||
        !Number.isSafeInteger(value.additions) ||
        !Number.isSafeInteger(value.deletions) ||
        !Number.isSafeInteger(value.changes) ||
        (value.previous_filename !== undefined && typeof value.previous_filename !== 'string')
      )
        throw new GitHubAppError('invalid_pull_request_file');
      return value as unknown as PullRequestFile;
    });
  }

  async getCommitTree(sha: string): Promise<string> {
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('invalid commit SHA');
    const result = await this.getJson(
      `/repos/${this.config.repositoryFullName}/git/commits/${sha}`,
    );
    if (
      !(isRecord(result) && isRecord(result.tree)) ||
      typeof result.tree.sha !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(result.tree.sha)
    )
      throw new GitHubAppError('invalid_commit_tree_response');
    return result.tree.sha;
  }

  async getTree(treeSha: string): Promise<GitTreeEntry[]> {
    if (!/^[a-f0-9]{40,64}$/.test(treeSha)) throw new Error('invalid tree SHA');
    const result = await this.getJson(
      `/repos/${this.config.repositoryFullName}/git/trees/${treeSha}?recursive=1`,
    );
    if (!isRecord(result) || result.truncated !== false || !Array.isArray(result.tree))
      throw new GitHubAppError('incomplete_git_tree');
    return result.tree.map((value) => {
      if (
        !isRecord(value) ||
        typeof value.path !== 'string' ||
        value.path.length === 0 ||
        !['040000', '100644', '100755', '120000', '160000'].includes(String(value.mode)) ||
        !['tree', 'blob', 'commit'].includes(String(value.type)) ||
        typeof value.sha !== 'string' ||
        !/^[a-f0-9]{40,64}$/.test(value.sha)
      )
        throw new GitHubAppError('invalid_git_tree_entry');
      return value as unknown as GitTreeEntry;
    });
  }

  async getBlob(blobSha: string): Promise<GitHubBlob> {
    if (!/^[a-f0-9]{40,64}$/.test(blobSha)) throw new Error('invalid blob SHA');
    const result = await this.getJson(
      `/repos/${this.config.repositoryFullName}/git/blobs/${blobSha}`,
    );
    if (
      !isRecord(result) ||
      result.sha !== blobSha ||
      !Number.isSafeInteger(result.size) ||
      Number(result.size) < 0 ||
      Number(result.size) > MAX_REVIEW_BLOB_BYTES ||
      result.encoding !== 'base64' ||
      typeof result.content !== 'string'
    )
      throw new GitHubAppError('invalid_or_oversized_git_blob');
    return result as unknown as GitHubBlob;
  }

  async listCheckRuns(sha: string): Promise<GitHubCheckRun[]> {
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('invalid commit SHA');
    const runs = await this.getPaginated(
      `/repos/${this.config.repositoryFullName}/commits/${sha}/check-runs?filter=latest`,
      'check_runs',
    );
    if (runs.length >= MAX_PAGES * 100) throw new GitHubAppError('check_run_limit');
    return runs.map((value) => {
      if (!isRecord(value)) throw new GitHubAppError('invalid_check_run');
      const app = isRecord(value.app) ? value.app : null;
      const suite = isRecord(value.check_suite) ? value.check_suite : null;
      if (
        !(Number.isSafeInteger(value.id) && suite && Number.isSafeInteger(suite.id)) ||
        typeof value.name !== 'string' ||
        value.name.length === 0 ||
        value.name.length > 200 ||
        value.head_sha !== sha ||
        typeof value.status !== 'string' ||
        !(value.conclusion === null || typeof value.conclusion === 'string') ||
        !(value.completed_at === null || typeof value.completed_at === 'string') ||
        !(
          value.external_id === undefined ||
          value.external_id === null ||
          typeof value.external_id === 'string'
        ) ||
        (typeof value.external_id === 'string' && value.external_id.length > 255) ||
        (typeof value.completed_at === 'string' &&
          !Number.isFinite(Date.parse(value.completed_at))) ||
        !app ||
        !Number.isSafeInteger(app.id) ||
        typeof app.slug !== 'string'
      )
        throw new GitHubAppError('invalid_check_run');
      return {
        id: Number(value.id),
        check_suite: { id: Number(suite.id) },
        name: value.name,
        head_sha: value.head_sha,
        status: value.status,
        conclusion: value.conclusion,
        completed_at: value.completed_at,
        ...(value.external_id === undefined ? {} : { external_id: value.external_id }),
        ...(isRecord(value.output) &&
        typeof value.output.summary === 'string' &&
        Buffer.byteLength(value.output.summary, 'utf8') <= 64 * 1024
          ? {
              outputSummarySha256: createHash('sha256')
                .update(value.output.summary, 'utf8')
                .digest('hex'),
            }
          : {}),
        app: { id: Number(app.id), slug: app.slug },
      };
    });
  }

  async listWorkflowRuns(sha: string): Promise<ReviewWorkflowRun[]> {
    if (!this.config.receiptEvaluationEnabled)
      throw new GitHubAppError('receipt_workflow_access_disabled');
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('invalid commit SHA');
    const runs = await this.getPaginated(
      `/repos/${this.config.repositoryFullName}/actions/runs?head_sha=${sha}`,
      'workflow_runs',
    );
    if (runs.length > 1000) throw new GitHubAppError('workflow_run_limit');
    const parsed = runs.map((value) => {
      if (
        !(
          isRecord(value) &&
          isRecord(value.repository) &&
          isRecord(value.head_repository) &&
          Number.isSafeInteger(value.id) &&
          Number.isSafeInteger(value.check_suite_id) &&
          Number.isSafeInteger(value.workflow_id) &&
          Number.isSafeInteger(value.run_attempt) &&
          Number(value.run_attempt) > 0 &&
          Number.isSafeInteger(value.repository.id) &&
          Number.isSafeInteger(value.head_repository.id)
        ) ||
        typeof value.path !== 'string' ||
        typeof value.event !== 'string' ||
        value.head_sha !== sha ||
        typeof value.status !== 'string' ||
        !(value.conclusion === null || typeof value.conclusion === 'string')
      )
        throw new GitHubAppError('invalid_workflow_run');
      return value as unknown as ReviewWorkflowRun;
    });
    const newest = new Map<number, ReviewWorkflowRun>();
    for (const run of parsed) {
      if (run.event !== 'pull_request' || run.repository.id !== this.config.repositoryId) continue;
      const previous = newest.get(run.workflow_id);
      if (!previous || run.id > previous.id) newest.set(run.workflow_id, run);
    }
    for (const run of newest.values()) {
      if (run.status !== 'completed' || run.conclusion !== 'success') continue;
      try {
        const jobs = await this.getPaginated(
          `/repos/${this.config.repositoryFullName}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`,
          'jobs',
        );
        if (!run.run_attempt || run.run_attempt > MAX_REVIEW_WORKFLOW_ATTEMPTS)
          throw new Error('CI attempt limit');
        const previous: unknown[] = [];
        for (let attempt = 1; attempt < run.run_attempt; attempt += 1) {
          previous.push(
            ...(await this.getPaginated(
              `/repos/${this.config.repositoryFullName}/actions/runs/${run.id}/attempts/${attempt}/jobs`,
              'jobs',
            )),
          );
          if (previous.length + jobs.length > 1000) throw new Error('CI job history limit');
        }
        if (!hasCompleteReviewWorkflowAttempt(jobs, previous, run))
          throw new Error('incomplete CI workflow attempt');
        const executions = [];
        for (const job of jobs) {
          const step = reviewWorkflowContextStep(job, run);
          if (!step) continue;
          const check = await this.getJson(
            `/repos/${this.config.repositoryFullName}/check-runs/${step.checkRunId}`,
          );
          if (
            !isRecord(check) ||
            check.id !== step.checkRunId ||
            check.head_sha !== sha ||
            !isRecord(check.app) ||
            check.app.id !== 15368 ||
            !isRecord(check.check_suite) ||
            check.check_suite.id !== run.check_suite_id ||
            check.status !== 'completed' ||
            check.conclusion !== 'success'
          )
            throw new Error('invalid CI job check linkage');
          const log = await this.getWorkflowStepLog(step.jobId, step.stepIndex);
          const execution: import('@revealui/security/review-receipt').ReviewWorkflowExecution = {
            jobName: isRecord(job) && typeof job.name === 'string' ? job.name : undefined,
            jobId: step.jobId,
            checkRunId: step.checkRunId,
            checkSuiteId: run.check_suite_id,
            context: parseReviewCiContextLog(log),
          };
          if (
            this.config.codeqlEvidenceEnabled &&
            isRecord(job) &&
            Array.isArray(job.steps) &&
            job.steps.some(
              (item) => isRecord(item) && item.name === 'Record processed review CodeQL context',
            )
          ) {
            const post = reviewWorkflowContextStep(
              job,
              run,
              'Record processed review CodeQL context',
            );
            if (!post) throw new Error('missing trusted CodeQL output');
            const { sarifId, ...context } = parseReviewCodeqlContextLog(
              await this.getWorkflowStepLog(post.jobId, post.stepIndex),
            );
            const upload = await this.getJson(
              `/repos/${this.config.repositoryFullName}/code-scanning/sarifs/${sarifId}`,
            );
            const expectedUrl = `${GITHUB_API}/repos/${this.config.repositoryFullName}/code-scanning/analyses?sarif_id=${sarifId}`;
            if (
              !isRecord(upload) ||
              upload.processing_status !== 'complete' ||
              upload.analyses_url !== expectedUrl
            )
              throw new Error('CodeQL analysis not processed');
            const analyses = await this.getPaginated(
              `/repos/${this.config.repositoryFullName}/code-scanning/analyses?sarif_id=${sarifId}`,
            );
            execution.codeql = { sarifId, context, processingStatus: 'complete', analyses };
          }
          executions.push(execution);
        }
        run.executionEvidence = executions;
      } catch (error) {
        if (error instanceof GitHubAppError && error.code === 'github_rate_limited') throw error;
        // Missing or unsupported authoritative evidence cannot clear a receipt.
        run.executionEvidence = [];
      }
    }
    return parsed;
  }

  private async getWorkflowStepLog(jobId: number, stepIndex: number): Promise<string> {
    const token = await this.installationToken();
    const signal = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
    const url = new URL(
      `/repos/${this.config.repositoryFullName}/actions/jobs/${jobId}/steps/${stepIndex}/logs`,
      GITHUB_API,
    );
    let response: Response;
    try {
      response = await awaitGitHubResponse(
        this.fetchImpl(url, {
          redirect: 'manual',
          signal,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'x-github-api-version': API_VERSION,
            'user-agent': 'RevealFleet-Review-Controller',
          },
        }),
        signal,
        'workflow_step_log_unavailable',
      );
    } catch {
      throw new GitHubAppError('workflow_step_log_unavailable');
    }
    discardGitHubResponse(response);
    if (response.status !== 302) throw new GitHubAppError('workflow_step_log_unavailable');
    const location = response.headers.get('location');
    if (!location) throw new GitHubAppError('workflow_step_log_unavailable');
    let download: URL;
    try {
      download = new URL(location);
    } catch {
      throw new GitHubAppError('workflow_step_log_url_untrusted');
    }
    if (
      download.protocol !== 'https:' ||
      download.username ||
      download.password ||
      download.port ||
      !(
        download.hostname.endsWith('.blob.core.windows.net') ||
        download.hostname.endsWith('.actions.githubusercontent.com')
      )
    )
      throw new GitHubAppError('workflow_step_log_url_untrusted');
    // The signed download receives no App credential and cannot redirect.
    let result: Response;
    try {
      result = await awaitGitHubResponse(
        this.fetchImpl(download, { redirect: 'error', signal }),
        signal,
        'workflow_step_log_unavailable',
      );
    } catch {
      throw new GitHubAppError('workflow_step_log_unavailable');
    }
    if (!result.ok) {
      discardGitHubResponse(result);
      throw new GitHubAppError('workflow_step_log_unavailable');
    }
    return readGitHubResponse(
      result,
      signal,
      GITHUB_STEP_LOG_MAX_BYTES,
      'workflow_step_log_too_large',
      'workflow_step_log_unavailable',
    );
  }

  async upsertReceiptCheckRun(input: {
    headSha: string;
    externalId: string;
    eligible: boolean;
    receiptEnvelope?: string;
  }): Promise<ReceiptCheckRunResult> {
    if (!/^[a-f0-9]{40,64}$/.test(input.headSha)) throw new Error('invalid commit SHA');
    if (!/^[A-Za-z0-9._:-]{1,255}$/.test(input.externalId))
      throw new Error('invalid receipt check external ID');
    if (input.eligible && !input.receiptEnvelope)
      throw new Error('eligible receipt check requires a signed envelope');
    if (input.receiptEnvelope) parseReviewReceiptEnvelope(input.receiptEnvelope);
    const conclusion = input.eligible ? 'success' : 'failure';
    const output = input.eligible
      ? {
          title: 'Receipt evidence is ready',
          summary: `Exact-head review and required check evidence passed receipt evaluation.\n\n<!-- revealui-review-receipt:v1 -->\n${input.receiptEnvelope}`,
        }
      : {
          title: 'Receipt evidence is not ready',
          summary: 'Receipt evaluation did not pass. Existing branch protection remains in force.',
        };
    const currentRuns = await this.listCheckRuns(input.headSha);
    const matches = currentRuns.filter(
      (run) =>
        run.name === 'RevealUI Receipt' &&
        run.app.id === this.config.appId &&
        run.external_id === input.externalId,
    );
    if (matches.length > 1) throw new GitHubAppError('receipt_check_run_ambiguous');
    const existing = matches[0];
    if (
      existing?.status === 'completed' &&
      existing.conclusion === conclusion &&
      (!input.eligible ||
        existing.outputSummarySha256 ===
          createHash('sha256').update(output.summary, 'utf8').digest('hex'))
    )
      return {
        id: existing.id,
        name: 'RevealUI Receipt',
        head_sha: input.headSha,
        status: 'completed',
        conclusion,
        external_id: input.externalId,
      };
    const body = {
      name: 'RevealUI Receipt',
      external_id: input.externalId,
      status: 'completed',
      conclusion,
      completed_at: new Date(this.now()).toISOString(),
      output,
    };
    const result = existing
      ? await this.patchJson(
          `/repos/${this.config.repositoryFullName}/check-runs/${existing.id}`,
          body,
        )
      : await this.postJson(`/repos/${this.config.repositoryFullName}/check-runs`, {
          ...body,
          head_sha: input.headSha,
        });
    if (
      !(isRecord(result) && Number.isSafeInteger(result.id)) ||
      result.name !== 'RevealUI Receipt' ||
      result.head_sha !== input.headSha ||
      result.status !== 'completed' ||
      result.conclusion !== conclusion ||
      result.external_id !== input.externalId
    )
      throw new GitHubAppError('invalid_receipt_check_run_response');
    return {
      id: Number(result.id),
      name: 'RevealUI Receipt',
      head_sha: input.headSha,
      status: 'completed',
      conclusion,
      external_id: input.externalId,
    };
  }

  async listPullRequestReviewComments(
    pullNumber: number,
    reviewId: number,
    expectedHeadSha: string,
  ): Promise<GitHubPullRequestReviewComment[]> {
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0)
      throw new Error('invalid pull request number');
    if (!Number.isSafeInteger(reviewId) || reviewId <= 0) throw new Error('invalid review id');
    if (!/^[a-f0-9]{40,64}$/.test(expectedHeadSha)) throw new Error('invalid commit SHA');
    const comments = await this.getPaginated(
      `/repos/${this.config.repositoryFullName}/pulls/${pullNumber}/reviews/${reviewId}/comments`,
    );
    if (comments.length > MAX_PAGES * 100) throw new GitHubAppError('review_comment_limit');
    return comments.map((value) => {
      const user = isRecord(value) && isRecord(value.user) ? value.user : null;
      if (
        !(isRecord(value) && Number.isSafeInteger(value.id)) ||
        Number(value.id) <= 0 ||
        value.pull_request_review_id !== reviewId ||
        typeof value.path !== 'string' ||
        value.path.length === 0 ||
        value.path.length > 4096 ||
        !(value.line === null || (Number.isSafeInteger(value.line) && Number(value.line) > 0)) ||
        value.commit_id !== expectedHeadSha ||
        typeof value.body !== 'string' ||
        Buffer.byteLength(value.body, 'utf8') > 64 * 1024 ||
        !user ||
        !Number.isSafeInteger(user.id) ||
        Number(user.id) <= 0 ||
        typeof user.login !== 'string' ||
        typeof user.type !== 'string'
      )
        throw new GitHubAppError('invalid_review_comment');
      return {
        id: Number(value.id),
        pull_request_review_id: reviewId,
        path: value.path,
        line: value.line as number | null,
        commit_id: value.commit_id,
        body: value.body,
        user: { id: Number(user.id), login: user.login, type: user.type },
      };
    });
  }

  private async getPaginated(path: string, resultField?: string): Promise<unknown[]> {
    const values: unknown[] = [];
    let expectedCount: number | undefined;
    let next: URL | undefined = new URL(path, GITHUB_API);
    next.searchParams.set('per_page', '100');
    for (let page = 0; next && page < MAX_PAGES; page += 1) {
      const response = await this.request(next);
      let pageValues: unknown;
      if (resultField) {
        if (!(isRecord(response.body) && Array.isArray(response.body[resultField])))
          throw new GitHubAppError('invalid_paginated_response');
        if (page === 0) {
          if (
            !Number.isSafeInteger(response.body.total_count) ||
            Number(response.body.total_count) < 0
          )
            throw new GitHubAppError('invalid_paginated_response');
          expectedCount = Number(response.body.total_count);
        }
        pageValues = response.body[resultField];
      } else {
        pageValues = response.body;
      }
      if (!Array.isArray(pageValues)) throw new GitHubAppError('invalid_paginated_response');
      values.push(...pageValues);
      next = response.next;
    }
    if (next) throw new GitHubAppError('pagination_limit');
    if (expectedCount !== undefined && expectedCount !== values.length)
      throw new GitHubAppError('incomplete_paginated_response');
    return values;
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await this.request(new URL(path, GITHUB_API));
    return response.body;
  }

  private async postJson(path: string, body: unknown): Promise<unknown> {
    const response = await this.request(new URL(path, GITHUB_API), {
      method: 'POST',
      body,
    });
    return response.body;
  }

  private async patchJson(path: string, body: unknown): Promise<unknown> {
    const response = await this.request(new URL(path, GITHUB_API), {
      method: 'PATCH',
      body,
    });
    return response.body;
  }

  private async request(
    url: URL,
    options: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown } = {},
  ): Promise<{ body: unknown; next?: URL }> {
    const repositoryPath = `/repos/${this.config.repositoryFullName}/`;
    const canonicalPath = `/repositories/${this.config.repositoryId}/`;
    if (
      url.origin !== GITHUB_API ||
      url.username !== '' ||
      url.password !== '' ||
      url.hash !== '' ||
      !(
        url.pathname === repositoryPath.slice(0, -1) ||
        url.pathname === canonicalPath.slice(0, -1) ||
        url.pathname.startsWith(repositoryPath) ||
        url.pathname.startsWith(canonicalPath)
      )
    )
      throw new GitHubAppError('api_url_out_of_scope');
    if (this.config.role === 'publisher') {
      const path =
        url.pathname === repositoryPath.slice(0, -1)
          ? ''
          : url.pathname.startsWith(repositoryPath)
            ? url.pathname.slice(repositoryPath.length)
            : null;
      if (
        path === null ||
        !publisherApiOperation(
          path,
          options.method ?? 'GET',
          options.body,
          this.publisherIdentity().baseBranch,
        ) ||
        [...url.searchParams].some(
          ([key, value]) =>
            !(key === 'recursive' && value === '1' && /^git\/trees\/[a-f0-9]{40}$/.test(path)),
        )
      )
        throw new GitHubAppError('publisher_operation_denied');
    }
    if (this.rateLimitedUntil > this.now())
      throw new GitHubAppError('github_rate_limited', this.rateLimitedUntil);
    const token = await this.installationToken();
    const signal = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await awaitGitHubResponse(
        this.fetchImpl(url, {
          method: options.method ?? 'GET',
          redirect: 'error',
          signal,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
            'x-github-api-version': API_VERSION,
            'user-agent': 'RevealFleet-Review-Controller',
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        }),
        signal,
        'github_api_unavailable',
      );
    } catch {
      throw new GitHubAppError('github_api_unavailable');
    }
    if (!response.ok) {
      discardGitHubResponse(response);
      const retryAt = rateLimitRetryAt(response, this.now());
      if (retryAt !== undefined) {
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, retryAt);
        throw new GitHubAppError('github_rate_limited', this.rateLimitedUntil);
      }
      throw new GitHubAppError(`github_http_${response.status}`);
    }
    const raw = await readGitHubResponse(
      response,
      signal,
      GITHUB_MAX_RESPONSE_BYTES,
      'github_response_too_large',
      'github_response_unavailable',
    );
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new GitHubAppError('invalid_github_json');
    }
    const next = parseNextLink(
      response.headers.get('link'),
      url.pathname,
      repositoryPath,
      canonicalPath,
    );
    return { body, ...(next ? { next } : {}) };
  }

  private async installationToken(): Promise<string> {
    const now = this.now();
    if (this.cachedToken && this.cachedToken.expiresAt - 60_000 > now)
      return this.cachedToken.value;
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = this.createInstallationToken();
    try {
      const token = await this.tokenPromise;
      return token;
    } finally {
      this.tokenPromise = undefined;
    }
  }

  private async createInstallationToken(): Promise<string> {
    const nowSeconds = Math.floor(this.now() / 1000);
    const jwt = createAppJwt(this.config.appId, this.key, nowSeconds);
    const signal = AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await awaitGitHubResponse(
        this.fetchImpl(
          `${GITHUB_API}/app/installations/${this.config.installationId}/access_tokens`,
          {
            method: 'POST',
            redirect: 'error',
            signal,
            headers: {
              accept: 'application/vnd.github+json',
              authorization: `Bearer ${jwt}`,
              'content-type': 'application/json',
              'x-github-api-version': API_VERSION,
              'user-agent': 'RevealFleet-Review-Controller',
            },
            body: JSON.stringify({
              repository_ids: [this.config.repositoryId],
              permissions: installationPermissions(
                Boolean(this.config.receiptEvaluationEnabled),
                this.config.role,
                Boolean(this.config.codeqlEvidenceEnabled),
              ),
            }),
          },
        ),
        signal,
        'github_token_unavailable',
      );
    } catch {
      throw new GitHubAppError('github_token_unavailable');
    }
    if (!response.ok) {
      discardGitHubResponse(response);
      const retryAt = rateLimitRetryAt(response, this.now());
      if (retryAt !== undefined) {
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, retryAt);
        throw new GitHubAppError('github_rate_limited', this.rateLimitedUntil);
      }
      throw new GitHubAppError(`github_token_http_${response.status}`);
    }
    const raw = await readGitHubResponse(
      response,
      signal,
      GITHUB_TOKEN_MAX_RESPONSE_BYTES,
      'github_token_response_too_large',
      'github_token_unavailable',
    );
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new GitHubAppError('invalid_github_token_response');
    }
    if (
      !(isRecord(body) && isGitHubInstallationToken(body.token)) ||
      typeof body.expires_at !== 'string' ||
      !Number.isFinite(Date.parse(body.expires_at))
    )
      throw new GitHubAppError('invalid_github_token_response');
    const expiresAt = Date.parse(body.expires_at);
    if (expiresAt - this.now() <= 60_000) throw new GitHubAppError('short_github_token_lifetime');
    this.cachedToken = { value: body.token, expiresAt };
    return body.token;
  }
}

/** Fixed deadlines apply to headers and bodies, including transports that ignore abort. */
async function awaitGitHubResponse<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  code: string,
): Promise<T> {
  // An ignored abort may deliver headers after the caller already held. Discard that
  // late body without changing generic reader-chunk completion semantics.
  void pending
    .then((value) => {
      if (signal.aborted && value instanceof Response) discardGitHubResponse(value);
    })
    .catch(() => {
      // The raced operation reports its coded failure; no raw late exception is logged.
    });
  if (signal.aborted) throw new GitHubAppError(code);
  let abort: () => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new GitHubAppError(code));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
function discardGitHubResponse(response: Response): void {
  void response.body?.cancel().catch(() => {
    // Discard failure cannot authorize a response and must not leak transport details.
  });
}
async function readGitHubResponse(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  limitCode: string,
  unavailableCode: string,
): Promise<string> {
  if (!response.body) throw new GitHubAppError(unavailableCode);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await awaitGitHubResponse(reader.read(), signal, unavailableCode);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new GitHubAppError(limitCode);
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (error instanceof GitHubAppError) throw error;
    throw new GitHubAppError(unavailableCode);
  } finally {
    void reader.cancel().catch(() => {
      // Cleanup failure preserves the coded denial without disclosing response bytes.
    });
    reader.releaseLock();
  }
}

function rateLimitRetryAt(response: Response, now: number): number | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retryAfter = response.headers.get('retry-after');
  if (remaining !== '0' && retryAfter === null && response.status !== 429) return undefined;

  const resetSeconds = Number(response.headers.get('x-ratelimit-reset'));
  const retrySeconds = retryAfter === null ? NaN : Number(retryAfter);
  const retryDate = retryAfter === null ? NaN : Date.parse(retryAfter);
  const candidates = [
    Number.isFinite(resetSeconds) && resetSeconds > 0 ? resetSeconds * 1000 + 5_000 : NaN,
    Number.isFinite(retrySeconds) && retrySeconds >= 0 ? now + retrySeconds * 1000 + 5_000 : NaN,
    Number.isFinite(retryDate) ? retryDate + 5_000 : NaN,
  ].filter((value) => Number.isFinite(value) && value > now);
  return Math.min(now + 2 * 60 * 60_000, Math.max(now + 60_000, ...candidates));
}

function createAppJwt(
  appId: number,
  key: ReturnType<typeof createPrivateKey>,
  nowSeconds: number,
): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: nowSeconds - 60,
    exp: nowSeconds + 8 * 60,
    iss: String(appId),
  })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(key).toString('base64url')}`;
}

function parseNextLink(
  linkHeader: string | null,
  expectedPath: string,
  repositoryPath: string,
  canonicalPath: string,
): URL | undefined {
  if (!linkHeader) return undefined;
  const suffix = expectedPath.startsWith(repositoryPath)
    ? expectedPath.slice(repositoryPath.length)
    : expectedPath.startsWith(canonicalPath)
      ? expectedPath.slice(canonicalPath.length)
      : null;
  if (suffix === null) throw new GitHubAppError('api_url_out_of_scope');
  for (const segment of linkHeader.split(',')) {
    const match = segment.match(/^\s*<([^>]+)>\s*;\s*rel="next"\s*$/);
    if (!match?.[1]) continue;
    let next: URL;
    try {
      next = new URL(match[1]);
    } catch {
      throw new GitHubAppError('invalid_pagination_link');
    }
    if (
      next.origin !== GITHUB_API ||
      (next.pathname !== `${repositoryPath}${suffix}` &&
        next.pathname !== `${canonicalPath}${suffix}`)
    )
      throw new GitHubAppError('pagination_link_out_of_scope');
    return next;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
