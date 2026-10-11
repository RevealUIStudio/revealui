/**
 * Signed, exact-candidate review receipts for trusted merge admission.
 *
 * This module verifies receipts produced by an isolated controller. It does
 * not create receipts, fetch PR data, choose trusted keys, or authorize a
 * merge. Callers must obtain expected context and trusted keys from protected
 * configuration and current GitHub API state.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  sign,
  verify,
} from 'node:crypto';

export const REVIEW_RECEIPT_SCHEMA = 'revealfleet-review-receipt/v2';
const SHA_PATTERN = /^[a-f0-9]{40,64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_RECEIPT_BYTES = 48 * 1024;

/** Independent, exact-head security evidence required for receipt admission. */
export const REVIEW_RECEIPT_SECURITY_CHECKS = Object.freeze([
  { name: 'CodeQL', appId: 57789 },
  { name: 'Security Gate', appId: 15368 },
  { name: 'Dependency Review', appId: 15368 },
  { name: 'Secret Scanning (Gitleaks)', appId: 15368 },
] as const);

export interface ReviewCheckSelector {
  name: string;
  appId: number;
  workflowId?: number;
  workflowPath?: string;
  event?: 'pull_request';
  codeql?: { jobName: string; analysisKey: string; category: string; maximumResults: 0 };
}

export function validReviewCheckSelector(value: unknown): value is ReviewCheckSelector {
  if (!isRecord(value)) return false;
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    value.name.length > 200 ||
    value.name !== value.name.trim() ||
    !isSafeInteger(value.appId, 1)
  )
    return false;
  if (value.appId === 57789 && value.codeql !== undefined) {
    const policy = value.codeql;
    return (
      exactKeys(value, ['name', 'appId', 'workflowId', 'workflowPath', 'event', 'codeql']) &&
      validReviewCheckSelector({
        name: value.name,
        appId: 15368,
        workflowId: value.workflowId,
        workflowPath: value.workflowPath,
        event: value.event,
      }) &&
      isRecord(policy) &&
      exactKeys(policy, ['jobName', 'analysisKey', 'category', 'maximumResults']) &&
      policy.maximumResults === 0 &&
      ['jobName', 'analysisKey', 'category'].every(
        (key) =>
          typeof policy[key] === 'string' &&
          policy[key].length > 0 &&
          policy[key].length <= 200 &&
          policy[key] === policy[key].trim(),
      )
    );
  }
  if (value.appId === 15368)
    return (
      exactKeys(value, ['name', 'appId', 'workflowId', 'workflowPath', 'event']) &&
      isSafeInteger(value.workflowId, 1) &&
      typeof value.workflowPath === 'string' &&
      /^\.github\/workflows\/[a-zA-Z0-9._/-]+\.ya?ml$/.test(value.workflowPath) &&
      !value.workflowPath.split('/').includes('..') &&
      value.event === 'pull_request'
    );
  return exactKeys(value, ['name', 'appId']);
}

export interface ReviewHeadRepository {
  id: number;
  fullName: string;
}

/** Protected configuration authorizes exact repository identities, never PR-provided aliases. */
export function validReviewHeadRepositories(
  value: unknown,
): value is readonly ReviewHeadRepository[] {
  if (!Array.isArray(value) || value.length > 16) return false;
  const ids = new Set<number>();
  const names = new Set<string>();
  for (const repository of value) {
    if (
      !(
        isRecord(repository) &&
        exactKeys(repository, ['id', 'fullName']) &&
        isSafeInteger(repository.id, 1)
      ) ||
      typeof repository.fullName !== 'string' ||
      repository.fullName.length > 200 ||
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository.fullName) ||
      ids.has(repository.id) ||
      names.has(repository.fullName)
    )
      return false;
    ids.add(repository.id);
    names.add(repository.fullName);
  }
  return true;
}

/** Empty protected variables use the upstream-only policy; malformed values stop startup. */
export function parseReviewHeadRepositories(raw?: string): readonly ReviewHeadRepository[] {
  if (raw === undefined || raw.trim() === '') return [];
  if (raw.length > 16 * 1024) throw new Error('invalid protected head repository policy');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('invalid protected head repository policy');
  }
  if (!validReviewHeadRepositories(value))
    throw new Error('invalid protected head repository policy');
  return value;
}

export function isSupportedReviewHeadRepository(input: {
  repositoryId: number;
  repositoryFullName: string;
  headRepositoryId: number;
  headRepositoryFullName: string;
  allowedHeadRepositories?: readonly ReviewHeadRepository[];
}): boolean {
  const allowed = input.allowedHeadRepositories ?? [];
  if (
    !(
      validReviewHeadRepositories(allowed) &&
      isSafeInteger(input.repositoryId, 1) &&
      isSafeInteger(input.headRepositoryId, 1)
    ) ||
    typeof input.repositoryFullName !== 'string' ||
    input.repositoryFullName.length > 200 ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repositoryFullName) ||
    typeof input.headRepositoryFullName !== 'string' ||
    input.headRepositoryFullName.length > 200 ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.headRepositoryFullName)
  )
    return false;
  if (input.headRepositoryId === input.repositoryId)
    return input.headRepositoryFullName === input.repositoryFullName;
  return allowed.some(
    (repository) =>
      repository.id === input.headRepositoryId &&
      repository.fullName === input.headRepositoryFullName,
  );
}

/** One record emitted before any PR code runs, obtained only from its isolated Actions step. */
export const REVIEW_CI_CONTEXT_STEP = 'Record executed review CI context';
export const REVIEW_CI_CONTEXT_MARKER = 'REVEALFLEET_REVIEW_CI_CONTEXT ';
export interface ReviewCiContext {
  schema: 'revealfleet-review-ci-context/v1';
  repositoryId: number;
  headRepositoryId: number;
  pullRequest: number;
  runId: number;
  runAttempt: number;
  workflowSha: string;
  baseSha: string;
  headSha: string;
  mergeSha: string;
  treeSha: string;
}
export interface ReviewWorkflowExecution {
  jobName?: string;
  codeql?: {
    sarifId: string;
    context: ReviewCiContext;
    processingStatus: string;
    analyses: readonly unknown[];
  };
  jobId: number;
  checkRunId: number;
  checkSuiteId: number;
  context: ReviewCiContext;
}
/** Parse one bounded, canonical record from an authenticated, isolated step log. */
export function parseReviewCiContextLog(raw: string): ReviewCiContext {
  return parseReviewContextRecord(raw, false) as ReviewCiContext;
}
export function parseReviewCodeqlContextLog(raw: string): ReviewCiContext & { sarifId: string } {
  return parseReviewContextRecord(raw, true) as ReviewCiContext & { sarifId: string };
}
function parseReviewContextRecord(
  raw: string,
  codeql: boolean,
): ReviewCiContext | (ReviewCiContext & { sarifId: string }) {
  if (Buffer.byteLength(raw, 'utf8') > 64 * 1024) throw new Error('invalid review CI context log');
  const records = raw.split(/\r?\n/).filter((line) => line.includes(REVIEW_CI_CONTEXT_MARKER));
  if (records.length !== 1) throw new Error('invalid review CI context log');
  const line = records[0] ?? '';
  const match =
    /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z )?REVEALFLEET_REVIEW_CI_CONTEXT (\{.*\})$/.exec(
      line,
    );
  if (!match) throw new Error('invalid review CI context log');
  const value: unknown = JSON.parse(match[1] ?? '');
  if (codeql) {
    if (
      !isRecord(value) ||
      typeof value.sarifId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.sarifId)
    )
      throw new Error('invalid review CodeQL context log');
    const { sarifId: _id, ...context } = value;
    if (!validReviewCiContext(context) || JSON.stringify(value) !== match[1])
      throw new Error('invalid review CodeQL context log');
    return value as unknown as ReviewCiContext & { sarifId: string };
  }
  if (!validReviewCiContext(value) || JSON.stringify(value) !== match[1])
    throw new Error('invalid review CI context log');
  return value;
}
export function validReviewCiContext(value: unknown): value is ReviewCiContext {
  return (
    isRecord(value) &&
    exactKeys(value, [
      'schema',
      'repositoryId',
      'headRepositoryId',
      'pullRequest',
      'runId',
      'runAttempt',
      'workflowSha',
      'baseSha',
      'headSha',
      'mergeSha',
      'treeSha',
    ]) &&
    value.schema === 'revealfleet-review-ci-context/v1' &&
    ['repositoryId', 'headRepositoryId', 'pullRequest', 'runId', 'runAttempt'].every((key) =>
      isSafeInteger(value[key], 1),
    ) &&
    ['workflowSha', 'baseSha', 'headSha', 'mergeSha', 'treeSha'].every(
      (key) => typeof value[key] === 'string' && SHA_PATTERN.test(value[key]),
    )
  );
}

export const MAX_REVIEW_WORKFLOW_ATTEMPTS = 10;
/** A partial rerun cannot represent a full executed workflow attempt. */
export function hasCompleteReviewWorkflowAttempt(
  current: readonly unknown[],
  previous: readonly unknown[],
  run: ReviewWorkflowRun,
): boolean {
  if (!current.length || current.length + previous.length > 1000) return false;
  const names = new Set<string>();
  const valid = (job: unknown): job is Record<string, unknown> =>
    isRecord(job) &&
    isSafeInteger(job.id, 1) &&
    job.run_id === run.id &&
    job.head_sha === run.head_sha &&
    typeof job.name === 'string' &&
    job.name.length > 0 &&
    job.name.length <= 200;
  for (const job of current) {
    if (!valid(job) || names.has(String(job.name))) return false;
    names.add(String(job.name));
  }
  return previous.every((job) => valid(job) && names.has(String(job.name)));
}

/** GitHub job metadata anchors the isolated step; skipped jobs never claim checkout evidence. */
export function reviewWorkflowContextStep(
  value: unknown,
  run: ReviewWorkflowRun,
  stepName = REVIEW_CI_CONTEXT_STEP,
): { jobId: number; checkRunId: number; stepIndex: number } | null {
  if (
    !(isRecord(value) && isSafeInteger(value.id, 1)) ||
    value.run_id !== run.id ||
    value.head_sha !== run.head_sha ||
    value.status !== 'completed' ||
    (value.run_attempt !== undefined && value.run_attempt !== run.run_attempt)
  )
    throw new Error('invalid review CI job');
  if (value.conclusion === 'skipped') return null;
  if (
    value.conclusion !== 'success' ||
    !Array.isArray(value.steps) ||
    value.steps.length > 100 ||
    typeof value.check_run_url !== 'string'
  )
    throw new Error('invalid review CI job');
  const check = /\/check-runs\/([1-9][0-9]*)$/.exec(value.check_run_url);
  if (!(check && isSafeInteger(Number(check[1]), 1))) throw new Error('invalid review CI job');
  const indexes = value.steps.flatMap((step, index) =>
    isRecord(step) && step.name === stepName ? [index] : [],
  );
  if (indexes.length !== 1) throw new Error('missing isolated review CI context step');
  const index = indexes[0] ?? -1;
  const step = value.steps[index];
  if (
    !isRecord(step) ||
    step.number !== index + 1 ||
    step.status !== 'completed' ||
    step.conclusion !== 'success' ||
    typeof step.started_at !== 'string' ||
    typeof step.completed_at !== 'string' ||
    typeof value.started_at !== 'string' ||
    typeof value.completed_at !== 'string' ||
    ![step.started_at, step.completed_at, value.started_at, value.completed_at].every((time) =>
      Number.isFinite(Date.parse(time)),
    ) ||
    Date.parse(step.started_at) < Date.parse(value.started_at) ||
    Date.parse(step.completed_at) < Date.parse(step.started_at) ||
    Date.parse(step.completed_at) > Date.parse(value.completed_at)
  )
    throw new Error('invalid isolated review CI context step');
  return { jobId: Number(value.id), checkRunId: Number(check[1]), stepIndex: index };
}

export interface ReviewWorkflowRun {
  run_attempt?: number;
  executionEvidence?: readonly ReviewWorkflowExecution[];
  id: number;
  check_suite_id: number;
  head_sha: string;
  workflow_id: number;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  repository: { id: number };
  head_repository: { id: number };
}

export interface ReviewCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  completed_at: string | null;
  check_suite: { id: number };
  app: { id: number };
}

/** Resolve live checks through the trusted workflow run, never by Actions name alone. */
export function resolveReviewRequiredChecks(input: {
  selectors: readonly ReviewCheckSelector[];
  checkRuns: readonly ReviewCheckRun[];
  workflowRuns: readonly ReviewWorkflowRun[];
  repositoryId: number;
  headSha: string;
  headRepositoryId: number;
  changedFiles: readonly string[];
  pullRequest?: number;
  baseSha?: string;
  mergeCandidateSha?: string;
  mergeCandidateTreeSha?: string;
}): { ok: true; checks: ReviewCheckRun[] } | { ok: false; reason: string } {
  if (!(isSafeInteger(input.repositoryId, 1) && isSafeInteger(input.headRepositoryId, 1)))
    return { ok: false, reason: 'receipt_repository_context_incomplete' };
  const checks: ReviewCheckRun[] = [];
  const workflowSurfaceChanged =
    input.changedFiles.length >= 3000 ||
    input.changedFiles.some(
      (path) =>
        path.startsWith('.github/workflows/') ||
        path.startsWith('.github/actions/') ||
        path.startsWith('.github/codeql/'),
    );
  for (const selector of input.selectors) {
    let matches = input.checkRuns.filter(
      (run) => run.name === selector.name && run.app?.id === selector.appId,
    );
    if (selector.appId === 15368 || (selector.appId === 57789 && selector.codeql)) {
      if (!validReviewCheckSelector(selector) || workflowSurfaceChanged)
        return { ok: false, reason: 'receipt_workflow_provenance_untrusted' };
      const trustedRuns = input.workflowRuns.filter(
        (run) =>
          run.workflow_id === selector.workflowId &&
          run.path === selector.workflowPath &&
          run.event === selector.event &&
          run.head_sha === input.headSha &&
          run.repository?.id === input.repositoryId &&
          run.head_repository?.id === input.headRepositoryId,
      );
      if (trustedRuns.length === 0)
        return { ok: false, reason: 'receipt_required_workflow_run_missing' };
      const latest = trustedRuns.reduce((a, b) => (a.id > b.id ? a : b));
      if (latest.status !== 'completed' || latest.conclusion !== 'success')
        return { ok: false, reason: 'receipt_required_workflow_run_not_successful' };
      const evidence = latest.executionEvidence;
      if (
        !(Array.isArray(evidence) && evidence.length) ||
        evidence.length > 1000 ||
        !isSafeInteger(latest.run_attempt, 1) ||
        Number(latest.run_attempt) > MAX_REVIEW_WORKFLOW_ATTEMPTS
      )
        return { ok: false, reason: 'receipt_executed_ci_context_missing' };
      const jobIds = new Set<number>();
      for (const execution of evidence) {
        if (!isRecord(execution))
          return { ok: false, reason: 'receipt_executed_ci_context_mismatch' };
        const context = execution.context;
        if (
          !(
            validReviewCiContext(context) &&
            isSafeInteger(execution.jobId, 1) &&
            isSafeInteger(execution.checkRunId, 1)
          ) ||
          jobIds.has(execution.jobId) ||
          execution.checkSuiteId !== latest.check_suite_id ||
          context.repositoryId !== input.repositoryId ||
          context.headRepositoryId !== input.headRepositoryId ||
          context.pullRequest !== input.pullRequest ||
          context.runId !== latest.id ||
          context.runAttempt !== latest.run_attempt ||
          context.headSha !== input.headSha ||
          context.baseSha !== input.baseSha ||
          context.mergeSha !== input.mergeCandidateSha ||
          context.treeSha !== input.mergeCandidateTreeSha ||
          context.workflowSha !== context.mergeSha
        )
          return { ok: false, reason: 'receipt_executed_ci_context_mismatch' };
        jobIds.add(execution.jobId);
      }
      if (selector.appId === 57789) {
        const producers = evidence.filter(
          (execution) => execution.jobName === selector.codeql?.jobName,
        );
        const execution = producers[0];
        const result = execution?.codeql;
        const analysis = result?.analyses?.[0];
        if (
          producers.length !== 1 ||
          !result ||
          result.processingStatus !== 'complete' ||
          !validReviewCiContext(result.context) ||
          JSON.stringify(result.context) !== JSON.stringify(execution?.context) ||
          !Array.isArray(result.analyses) ||
          result.analyses.length !== 1 ||
          !isRecord(analysis) ||
          !isSafeInteger(analysis.id, 1) ||
          analysis.sarif_id !== result.sarifId ||
          analysis.commit_sha !== input.mergeCandidateSha ||
          analysis.ref !== `refs/pull/${input.pullRequest}/merge` ||
          analysis.analysis_key !== selector.codeql?.analysisKey ||
          analysis.category !== selector.codeql?.category ||
          analysis.error !== '' ||
          analysis.warning !== '' ||
          analysis.results_count !== 0 ||
          !isSafeInteger(analysis.rules_count, 1) ||
          !isRecord(analysis.tool) ||
          analysis.tool.name !== 'CodeQL' ||
          typeof analysis.tool.version !== 'string' ||
          !analysis.tool.version.length
        )
          return { ok: false, reason: 'receipt_codeql_processed_analysis_missing_or_nonzero' };
      } else {
        matches = matches.filter(
          (run) =>
            run.check_suite?.id === latest.check_suite_id &&
            evidence.some((execution) => execution.checkRunId === run.id),
        );
      }
    } else if (selector.appId === 57789) {
      return { ok: false, reason: 'receipt_external_check_execution_provenance_unsupported' };
    } else if (selector.workflowId || selector.workflowPath || selector.event) {
      return { ok: false, reason: 'receipt_workflow_provenance_untrusted' };
    }
    if (matches.length !== 1)
      return { ok: false, reason: 'receipt_required_check_selector_not_unique' };
    const run = matches[0];
    if (
      !run ||
      run.head_sha !== input.headSha ||
      run.status !== 'completed' ||
      run.conclusion !== 'success' ||
      !run.completed_at ||
      !Number.isFinite(Date.parse(run.completed_at)) ||
      !Number.isSafeInteger(run.id) ||
      !Number.isSafeInteger(run.check_suite?.id)
    )
      return { ok: false, reason: 'receipt_required_check_missing_or_stale' };
    checks.push(run);
  }
  return { ok: true, checks };
}

export function hasReviewReceiptSecurityChecks(
  checks: readonly { name: string; appId: number }[],
): boolean {
  const selectors = new Set(checks.map((check) => `${check.appId}:${check.name}`));
  return REVIEW_RECEIPT_SECURITY_CHECKS.every((check) =>
    selectors.has(`${check.appId}:${check.name}`),
  );
}

export function hasReviewReceiptCiCheck(checks: readonly ReviewCheckSelector[]): boolean {
  return checks.some(
    (check) =>
      check.name === 'CI Feedback' &&
      check.appId === 15368 &&
      check.workflowPath === '.github/workflows/ci.yml' &&
      check.event === 'pull_request' &&
      Number.isSafeInteger(check.workflowId) &&
      Number(check.workflowId) > 0,
  );
}

export interface ReviewReceipt {
  schema: typeof REVIEW_RECEIPT_SCHEMA;
  receiptId: string;
  issuedAt: string;
  expiresAt: string;
  repository: { id: number; fullName: string };
  pullRequest: number;
  head: { sha: string; treeSha: string; repository: ReviewHeadRepository };
  base: { sha: string; treeSha: string };
  mergeCandidate: { treeSha: string };
  manifest: { sha256: string; fileCount: number };
  policy: { version: string; classifierVersion: string };
  reviews: Array<{
    /** Stable principal ID normalized by the trusted controller across providers. */
    reviewerId: string;
    system: string;
    executionId: string;
    evidenceSha256?: string;
    revisionSha: string;
    verdict: 'approve' | 'request-changes';
    criticalFindings: number;
    highFindings: number;
  }>;
  checks: Array<{
    name: string;
    appId: number;
    checkRunId: number;
    checkSuiteId: number;
    conclusion: 'success';
    evidenceSha256: string;
  }>;
  decision: 'approve';
}

export interface ReviewReceiptEnvelope {
  keyId: string;
  receipt: ReviewReceipt;
  signature: string;
}

export interface ReviewReceiptContext {
  repositoryId: number;
  repositoryFullName: string;
  headRepositoryId: number;
  headRepositoryFullName: string;
  pullRequest: number;
  headSha: string;
  headTreeSha: string;
  baseSha: string;
  baseTreeSha: string;
  mergeCandidateTreeSha: string;
  manifestSha256: string;
  policyVersion: string;
  classifierVersion: string;
  /** Current GitHub API observations, fetched for this exact head SHA. */
  requiredChecks: readonly {
    name: string;
    appId: number;
    checkRunId: number;
    checkSuiteId: number;
  }[];
  minimumIndependentReviews: number;
  maxReceiptLifetimeMs: number;
  now?: Date;
}

export interface ReviewReceiptResult {
  ok: boolean;
  reason?: string;
  receiptId?: string;
}

/** Stable digest for the exact current successful GitHub check observation. */
/** Immutable native review identity and body evidence; state/comments are checked live. */
export function reviewReceiptReviewEvidenceSha256(input: {
  reviewId: number;
  reviewerId: number;
  reviewerLogin: string;
  headSha: string;
  submittedAt: string;
  bodySha256: string;
}): string {
  if (
    !(
      isSafeInteger(input.reviewId, 1) &&
      isSafeInteger(input.reviewerId, 1) &&
      isNonEmptyString(input.reviewerLogin, 128) &&
      isSha(input.headSha) &&
      isSha256(input.bodySha256) &&
      Number.isFinite(Date.parse(input.submittedAt))
    )
  )
    throw new Error('invalid-native-review-evidence');
  return createHash('sha256')
    .update(
      JSON.stringify({
        reviewId: input.reviewId,
        reviewerId: input.reviewerId,
        reviewerLogin: input.reviewerLogin,
        headSha: input.headSha,
        submittedAt: new Date(input.submittedAt).toISOString(),
        bodySha256: input.bodySha256,
      }),
    )
    .digest('hex');
}

export function reviewReceiptCheckEvidenceSha256(input: {
  name: string;
  appId: number;
  checkRunId: number;
  checkSuiteId: number;
  headSha: string;
  status: string;
  conclusion: string;
  completedAt: string;
}): string {
  if (
    !(
      isNonEmptyString(input.name, 200) &&
      isSafeInteger(input.appId, 1) &&
      isSafeInteger(input.checkRunId, 1) &&
      isSafeInteger(input.checkSuiteId, 1) &&
      isSha(input.headSha)
    ) ||
    input.status !== 'completed' ||
    input.conclusion !== 'success' ||
    !isNonEmptyString(input.completedAt, 32) ||
    !Number.isFinite(Date.parse(input.completedAt))
  )
    throw new Error('invalid review receipt check evidence');
  return createHash('sha256')
    .update(
      JSON.stringify({
        name: input.name,
        appId: input.appId,
        checkRunId: input.checkRunId,
        checkSuiteId: input.checkSuiteId,
        headSha: input.headSha,
        status: input.status,
        conclusion: input.conclusion,
        completedAt: input.completedAt,
      }),
      'utf8',
    )
    .digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

function isSafeInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && (value as number) >= minimum;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 32) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validReviewReceipt(value: unknown): value is ReviewReceipt {
  if (!isRecord(value)) return false;
  if (
    !exactKeys(value, [
      'schema',
      'receiptId',
      'issuedAt',
      'expiresAt',
      'repository',
      'pullRequest',
      'head',
      'base',
      'mergeCandidate',
      'manifest',
      'policy',
      'reviews',
      'checks',
      'decision',
    ]) ||
    value.schema !== REVIEW_RECEIPT_SCHEMA ||
    !isNonEmptyString(value.receiptId, 128) ||
    !isIsoTimestamp(value.issuedAt) ||
    !isIsoTimestamp(value.expiresAt) ||
    value.decision !== 'approve' ||
    !isSafeInteger(value.pullRequest, 1)
  )
    return false;

  const repository = value.repository;
  const head = value.head;
  const base = value.base;
  const candidate = value.mergeCandidate;
  const manifest = value.manifest;
  const policy = value.policy;
  if (
    !(
      isRecord(repository) &&
      exactKeys(repository, ['id', 'fullName']) &&
      isSafeInteger(repository.id, 1) &&
      isNonEmptyString(repository.fullName, 200) &&
      /^[^/\s]+\/[^/\s]+$/.test(repository.fullName) &&
      isRecord(head) &&
      exactKeys(head, ['sha', 'treeSha', 'repository']) &&
      isRecord(head.repository) &&
      exactKeys(head.repository, ['id', 'fullName']) &&
      isSafeInteger(head.repository.id, 1) &&
      typeof head.repository.fullName === 'string' &&
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(head.repository.fullName) &&
      isSha(head.sha) &&
      isSha(head.treeSha) &&
      isRecord(base) &&
      exactKeys(base, ['sha', 'treeSha']) &&
      isSha(base.sha) &&
      isSha(base.treeSha) &&
      isRecord(candidate) &&
      exactKeys(candidate, ['treeSha']) &&
      isSha(candidate.treeSha) &&
      isRecord(manifest) &&
      exactKeys(manifest, ['sha256', 'fileCount']) &&
      isSha256(manifest.sha256) &&
      isSafeInteger(manifest.fileCount) &&
      isRecord(policy) &&
      exactKeys(policy, ['version', 'classifierVersion']) &&
      isNonEmptyString(policy.version, 128) &&
      isNonEmptyString(policy.classifierVersion, 128) &&
      Array.isArray(value.reviews)
    ) ||
    value.reviews.length > 16 ||
    !Array.isArray(value.checks) ||
    value.checks.length > 128
  )
    return false;

  for (const review of value.reviews) {
    if (
      !(
        isRecord(review) &&
        exactKeys(review, [
          'reviewerId',
          'system',
          'executionId',
          'revisionSha',
          'verdict',
          'criticalFindings',
          'highFindings',
          ...(review.evidenceSha256 === undefined ? [] : ['evidenceSha256']),
        ]) &&
        (review.evidenceSha256 === undefined || isSha256(review.evidenceSha256)) &&
        isNonEmptyString(review.reviewerId, 128) &&
        isNonEmptyString(review.system, 64) &&
        isNonEmptyString(review.executionId, 128) &&
        isSha(review.revisionSha) &&
        ['approve', 'request-changes'].includes(String(review.verdict)) &&
        isSafeInteger(review.criticalFindings) &&
        isSafeInteger(review.highFindings)
      )
    )
      return false;
  }
  for (const check of value.checks) {
    if (
      !(
        isRecord(check) &&
        exactKeys(check, [
          'name',
          'appId',
          'checkRunId',
          'checkSuiteId',
          'conclusion',
          'evidenceSha256',
        ]) &&
        isNonEmptyString(check.name, 200) &&
        isSafeInteger(check.appId, 1) &&
        isSafeInteger(check.checkRunId, 1) &&
        isSafeInteger(check.checkSuiteId, 1)
      ) ||
      check.conclusion !== 'success' ||
      !isSha256(check.evidenceSha256)
    )
      return false;
  }
  return true;
}

/** Canonical JSON with sorted object keys and preserved array order. */
function canonicalJson(value: unknown): string {
  const normalize = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(normalize);
    if (!isRecord(current)) return current;
    return Object.fromEntries(
      Object.keys(current)
        .sort()
        .map((key) => [key, normalize(current[key])]),
    );
  };
  return JSON.stringify(normalize(value));
}

export function canonicalReviewReceipt(receipt: ReviewReceipt): string {
  return canonicalJson(receipt);
}

/** Sign a validated receipt with the isolated controller's Ed25519 key. */
export function signReviewReceipt(input: {
  keyId: string;
  receipt: ReviewReceipt;
  privateKey: string | Buffer;
  expected: ReviewReceiptContext;
}): ReviewReceiptEnvelope {
  if (!(isNonEmptyString(input.keyId, 128) && validReviewReceipt(input.receipt)))
    throw new Error('invalid review receipt');
  let signingKey: KeyObject;
  try {
    signingKey = createPrivateKey(input.privateKey);
  } catch {
    throw new Error('invalid receipt signing key');
  }
  if (signingKey.asymmetricKeyType !== 'ed25519' || signingKey.type !== 'private')
    throw new Error('receipt signing key must be Ed25519 private key');
  const canonicalReceipt = canonicalReviewReceipt(input.receipt);
  if (Buffer.byteLength(canonicalReceipt, 'utf8') > MAX_RECEIPT_BYTES)
    throw new Error('review receipt size limit');
  const signature = sign(null, Buffer.from(canonicalReceipt, 'utf8'), signingKey);
  const envelope = {
    keyId: input.keyId,
    receipt: input.receipt,
    signature: signature.toString('base64'),
  };
  const publicKey = createPublicKey(signingKey).export({ type: 'spki', format: 'pem' }).toString();
  const verified = verifyReviewReceipt({
    envelope,
    trustedKeys: { [input.keyId]: publicKey },
    expected: input.expected,
  });
  if (!verified.ok) throw new Error(`receipt_not_admissible:${verified.reason}`);
  canonicalReviewReceiptEnvelope(envelope);
  return envelope;
}

/** Serialize the transport envelope without ambiguous field ordering/spacing. */
export function canonicalReviewReceiptEnvelope(envelope: ReviewReceiptEnvelope): string {
  const canonical = canonicalJson(envelope);
  if (Buffer.byteLength(canonical, 'utf8') > MAX_RECEIPT_BYTES)
    throw new Error('review receipt size limit');
  return canonical;
}

/** Parse only canonical transport bytes; duplicate keys and alternate encodings fail closed. */
export function parseReviewReceiptEnvelope(raw: string): unknown {
  if (Buffer.byteLength(raw, 'utf8') > MAX_RECEIPT_BYTES)
    throw new Error('review receipt size limit');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('malformed review receipt JSON');
  }
  if (canonicalJson(value) !== raw) throw new Error('non-canonical review receipt JSON');
  return value;
}

/** Verify signature, exact candidate, current policy and required check producers. */
export function verifyReviewReceipt(input: {
  envelope: unknown;
  trustedKeys: Readonly<Record<string, string>>;
  expected: ReviewReceiptContext;
}): ReviewReceiptResult {
  let envelope = input.envelope;
  if (typeof envelope === 'string') {
    try {
      envelope = parseReviewReceiptEnvelope(envelope);
    } catch (error) {
      return {
        ok: false,
        reason:
          error instanceof Error && error.message.includes('size limit')
            ? 'receipt-size-limit'
            : 'malformed-envelope',
      };
    }
  }
  if (!(isRecord(envelope) && exactKeys(envelope, ['keyId', 'receipt', 'signature'])))
    return { ok: false, reason: 'malformed-envelope' };
  if (!(isNonEmptyString(envelope.keyId, 128) && isNonEmptyString(envelope.signature, 2048)))
    return { ok: false, reason: 'malformed-envelope' };
  if (!validReviewReceipt(envelope.receipt)) return { ok: false, reason: 'malformed-receipt' };

  let serialized: string;
  try {
    serialized = canonicalReviewReceipt(envelope.receipt);
  } catch {
    return { ok: false, reason: 'malformed-receipt' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_RECEIPT_BYTES)
    return { ok: false, reason: 'receipt-size-limit' };

  const publicKey = input.trustedKeys[envelope.keyId];
  if (!isNonEmptyString(publicKey, 8192)) return { ok: false, reason: 'untrusted-key' };
  let verificationKey: KeyObject;
  try {
    verificationKey = createPublicKey(publicKey);
  } catch {
    return { ok: false, reason: 'invalid-trusted-key' };
  }
  if (verificationKey.asymmetricKeyType !== 'ed25519')
    return { ok: false, reason: 'unsupported-key-type' };
  try {
    const signature = Buffer.from(envelope.signature, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== envelope.signature)
      return { ok: false, reason: 'malformed-signature' };
    if (!verify(null, Buffer.from(serialized, 'utf8'), verificationKey, signature))
      return { ok: false, reason: 'invalid-signature' };
  } catch {
    return { ok: false, reason: 'invalid-signature' };
  }

  const { expected } = input;
  const now = expected.now ?? new Date();
  if (!Number.isFinite(now.getTime())) return { ok: false, reason: 'invalid-clock' };
  if (
    !(
      isSafeInteger(expected.repositoryId, 1) &&
      isSafeInteger(expected.headRepositoryId, 1) &&
      typeof expected.headRepositoryFullName === 'string' &&
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(expected.headRepositoryFullName) &&
      /^[^/\s]+\/[^/\s]+$/.test(expected.repositoryFullName) &&
      isSafeInteger(expected.pullRequest, 1) &&
      isSha(expected.headSha) &&
      isSha(expected.headTreeSha) &&
      isSha(expected.baseSha) &&
      isSha(expected.baseTreeSha) &&
      isSha(expected.mergeCandidateTreeSha) &&
      isSha256(expected.manifestSha256) &&
      isNonEmptyString(expected.policyVersion, 128) &&
      isNonEmptyString(expected.classifierVersion, 128) &&
      Number.isSafeInteger(expected.minimumIndependentReviews)
    ) ||
    expected.minimumIndependentReviews < 1 ||
    expected.minimumIndependentReviews > 16 ||
    !Number.isSafeInteger(expected.maxReceiptLifetimeMs) ||
    expected.maxReceiptLifetimeMs < 60_000 ||
    expected.maxReceiptLifetimeMs > 7 * 24 * 60 * 60 * 1000 ||
    !Array.isArray(expected.requiredChecks) ||
    expected.requiredChecks.length === 0 ||
    expected.requiredChecks.length > 128
  )
    return { ok: false, reason: 'invalid-expected-context' };
  const expectedCheckIds = new Set<string>();
  for (const check of expected.requiredChecks) {
    if (
      !(
        isRecord(check) &&
        isNonEmptyString(check.name, 200) &&
        isSafeInteger(check.appId, 1) &&
        isSafeInteger(check.checkRunId, 1) &&
        isSafeInteger(check.checkSuiteId, 1)
      )
    )
      return { ok: false, reason: 'invalid-required-check-policy' };
    const id = `${check.name}\u0000${check.appId}`;
    if (expectedCheckIds.has(id)) return { ok: false, reason: 'duplicate-required-check-policy' };
    expectedCheckIds.add(id);
  }
  const receipt = envelope.receipt;
  if (
    receipt.repository.id !== expected.repositoryId ||
    receipt.repository.fullName !== expected.repositoryFullName ||
    receipt.pullRequest !== expected.pullRequest ||
    receipt.head.repository.id !== expected.headRepositoryId ||
    receipt.head.repository.fullName !== expected.headRepositoryFullName ||
    receipt.head.sha !== expected.headSha ||
    receipt.head.treeSha !== expected.headTreeSha ||
    receipt.base.sha !== expected.baseSha ||
    receipt.base.treeSha !== expected.baseTreeSha ||
    receipt.mergeCandidate.treeSha !== expected.mergeCandidateTreeSha ||
    receipt.manifest.sha256 !== expected.manifestSha256 ||
    receipt.policy.version !== expected.policyVersion ||
    receipt.policy.classifierVersion !== expected.classifierVersion
  )
    return { ok: false, reason: 'stale-or-wrong-context' };

  const issuedAt = Date.parse(receipt.issuedAt);
  const expiresAt = Date.parse(receipt.expiresAt);
  if (issuedAt > now.getTime() || expiresAt <= now.getTime() || expiresAt <= issuedAt)
    return { ok: false, reason: 'expired-or-invalid-lifetime' };
  if (expiresAt - issuedAt > expected.maxReceiptLifetimeMs)
    return { ok: false, reason: 'receipt-lifetime-limit' };
  if (receipt.reviews.length < expected.minimumIndependentReviews)
    return { ok: false, reason: 'insufficient-independent-reviews' };
  const reviewers = new Set<string>();
  const systems = new Set<string>();
  const executions = new Set<string>();
  for (const review of receipt.reviews) {
    if (review.verdict !== 'approve' || review.revisionSha !== expected.headSha)
      return { ok: false, reason: 'review-hold-or-stale' };
    if (review.criticalFindings > 0 || review.highFindings > 0)
      return { ok: false, reason: 'blocking-findings' };
    if (
      reviewers.has(review.reviewerId) ||
      systems.has(review.system) ||
      executions.has(review.executionId)
    )
      return { ok: false, reason: 'duplicate-reviewers' };
    reviewers.add(review.reviewerId);
    systems.add(review.system);
    executions.add(review.executionId);
  }
  if (reviewers.size < expected.minimumIndependentReviews)
    return { ok: false, reason: 'duplicate-reviewers' };

  const actualChecks = new Map(
    receipt.checks.map((check) => [`${check.name}\u0000${check.appId}`, check]),
  );
  if (actualChecks.size !== receipt.checks.length)
    return { ok: false, reason: 'duplicate-receipt-checks' };
  for (const required of expected.requiredChecks) {
    const check = actualChecks.get(`${required.name}\u0000${required.appId}`);
    if (
      check?.conclusion !== 'success' ||
      check?.checkRunId !== required.checkRunId ||
      check?.checkSuiteId !== required.checkSuiteId
    )
      return { ok: false, reason: 'required-check-missing-or-stale' };
  }
  return { ok: true, receiptId: receipt.receiptId };
}
