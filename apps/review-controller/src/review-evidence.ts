import { createHash } from 'node:crypto';
import { GitHubAppError, isGitHubInstallationToken } from './github-app.js';
import type { PullRequestSnapshot } from './snapshot.js';
import { type TrustedReviewBinding, trustedReviewBinding } from './trusted-review-binding.js';
import {
  REVIEW_LENSES,
  REVIEW_MAX_ATTEMPTS,
  REVIEW_MIN_CONFIDENCE,
} from './trusted-review-contract.js';
import {
  type PrivateReviewOutcome,
  type ReviewDecision,
  type ReviewHold,
  type ReviewSample,
  validAssessment,
  validReviewHoldReason,
} from './trusted-reviewer.js';

export interface PrivateReviewEvidence<T extends PrivateReviewOutcome = PrivateReviewOutcome> {
  binding: TrustedReviewBinding;
  decision: T;
}

/** Recheck the existing acceptance grammar before evidence enters the private inbox. */
export function validPrivateReviewDecision(value: unknown): value is ReviewDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const decision = value as ReviewDecision;
  if (
    Object.keys(value).sort().join(',') !== 'assessments,findings,summary,verdict' ||
    !['approve', 'request_changes'].includes(decision.verdict) ||
    typeof decision.summary !== 'string' ||
    decision.summary.length > 2000 ||
    !Array.isArray(decision.findings) ||
    decision.findings.length > 20 ||
    decision.findings.some((item) => typeof item !== 'string' || item.length > 2000) ||
    !Array.isArray(decision.assessments) ||
    decision.assessments.length === 0 ||
    decision.assessments.length > REVIEW_LENSES.length * REVIEW_MAX_ATTEMPTS
  )
    return false;
  const progress = assessmentProgress(decision.assessments);
  if (!progress) return false;
  if (progress.denial)
    return (
      decision.verdict === 'request_changes' &&
      JSON.stringify(decision.findings) === JSON.stringify(progress.denial.findings)
    );
  return (
    decision.verdict === 'approve' &&
    decision.findings.length === 0 &&
    progress.lensIndex === REVIEW_LENSES.length
  );
}

/** HOLD carries a bounded unfinished execution prefix, never a clearance or denial. */
export function validPrivateReviewHold(value: unknown): value is ReviewHold {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const hold = value as ReviewHold;
  if (
    Object.keys(value).sort().join(',') !== 'assessments,reason,verdict' ||
    hold.verdict !== 'hold' ||
    !validReviewHoldReason(hold.reason)
  )
    return false;
  const progress = assessmentProgress(hold.assessments);
  if (!progress || progress.denial || progress.lensIndex === REVIEW_LENSES.length) return false;
  return hold.reason === 'review_model_uncertain'
    ? progress.attempts === REVIEW_MAX_ATTEMPTS
    : progress.attempts < REVIEW_MAX_ATTEMPTS;
}
export function validPrivateReviewOutcome(value: unknown): value is PrivateReviewOutcome {
  return validPrivateReviewDecision(value) || validPrivateReviewHold(value);
}

function assessmentProgress(
  samples: unknown,
): { lensIndex: number; attempts: number; denial?: ReviewSample['assessment'] } | null {
  if (!Array.isArray(samples) || samples.length > REVIEW_LENSES.length * REVIEW_MAX_ATTEMPTS)
    return null;
  let lensIndex = 0;
  let attempts = 0;
  for (const [index, sample] of samples.entries()) {
    if (
      !sample ||
      typeof sample !== 'object' ||
      Array.isArray(sample) ||
      Object.keys(sample).sort().join(',') !== 'assessment,lens' ||
      sample.lens !== REVIEW_LENSES[lensIndex] ||
      !validAssessment(sample.assessment) ||
      ++attempts > REVIEW_MAX_ATTEMPTS
    )
      return null;
    const assessment = sample.assessment;
    if (assessment.verdict === 'request_changes' || assessment.findings.length > 0)
      return index === samples.length - 1 ? { lensIndex, attempts, denial: assessment } : null;
    if (
      assessment.verdict === 'approve' &&
      assessment.confidence >= REVIEW_MIN_CONFIDENCE &&
      assessment.needs.length === 0
    ) {
      lensIndex++;
      attempts = 0;
    }
  }
  return { lensIndex, attempts };
}

export function privateReviewEvidence<T extends PrivateReviewOutcome>(
  snapshot: PullRequestSnapshot,
  decision: T,
  policyVersion: string,
  model: string,
): PrivateReviewEvidence<T> {
  if (!validPrivateReviewOutcome(decision))
    throw new GitHubAppError('invalid_private_review_evidence');
  return { binding: trustedReviewBinding(snapshot, policyVersion, model), decision };
}
export function reviewEvidenceSha256(evidence: PrivateReviewEvidence): string {
  return createHash('sha256').update(canonicalEvidenceJson(evidence)).digest('hex');
}

// JSONB normalizes object key order. Hash semantic JSON while preserving lens/sample order.
function canonicalEvidenceJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalEvidenceJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalEvidenceJson(item)}`)
      .join(',')}}`;
  }
  if (
    !(
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
  )
    throw new GitHubAppError('invalid_private_review_evidence');
  return JSON.stringify(value);
}

/** GitHub verifies the App signature and expiry; decoded caller claims never authorize intake. */
export async function authenticateReviewerApp(
  token: string | undefined,
  expectedAppId: number,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (
    !token ||
    token.length > 16 * 1024 ||
    !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) ||
    !Number.isSafeInteger(expectedAppId) ||
    expectedAppId <= 0
  )
    return false;
  const identity = await authenticationJson('https://api.github.com/app', token, fetchImpl);
  if (identity === false) return false;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity))
    throw new GitHubAppError('invalid_reviewer_identity');
  return (identity as { id?: unknown }).id === expectedAppId;
}

/** The submitted JWT must belong to the configured App, and GitHub must grant
 * that App a read-only token for exactly the configured installation/repository.
 * Neither decoded JWT claims nor a human/installation token authenticate intake.
 */
export async function authenticateRepositoryApp(
  token: string | undefined,
  scope: {
    appId: number;
    installationId: number;
    repositoryId: number;
    repositoryFullName: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (
    !(
      [scope.appId, scope.installationId, scope.repositoryId].every(
        (id) => Number.isSafeInteger(id) && id > 0,
      ) &&
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(scope.repositoryFullName) &&
      (await authenticateReviewerApp(token, scope.appId, fetchImpl))
    )
  )
    return false;
  const installation = await authenticationJson(
    `https://api.github.com/app/installations/${scope.installationId}`,
    token ?? '',
    fetchImpl,
  );
  if (
    !installation ||
    typeof installation !== 'object' ||
    Array.isArray(installation) ||
    (installation as { id?: unknown }).id !== scope.installationId ||
    (installation as { app_id?: unknown }).app_id !== scope.appId ||
    (installation as { suspended_at?: unknown }).suspended_at !== null
  )
    return false;
  const minted = await authenticationJson(
    `https://api.github.com/app/installations/${scope.installationId}/access_tokens`,
    token ?? '',
    fetchImpl,
    { repository_ids: [scope.repositoryId], permissions: { contents: 'read' } },
  );
  if (!minted || typeof minted !== 'object' || Array.isArray(minted)) return false;
  const credential = (minted as { token?: unknown }).token;
  if (!isGitHubInstallationToken(credential)) return false;
  const repository = await authenticationJson(
    `https://api.github.com/repos/${scope.repositoryFullName}`,
    `Bearer ${credential}`,
    fetchImpl,
  );
  return (
    repository !== null &&
    typeof repository === 'object' &&
    !Array.isArray(repository) &&
    (repository as { id?: unknown }).id === scope.repositoryId &&
    (repository as { full_name?: unknown }).full_name === scope.repositoryFullName
  );
}

async function authenticationJson(
  url: string,
  token: string,
  fetchImpl: typeof fetch,
  body?: unknown,
): Promise<unknown> {
  const signal = AbortSignal.timeout(15_000);
  const response = await fetchImpl(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: token,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'error',
    signal,
  });
  if ([401, 403, 404].includes(response.status)) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new GitHubAppError('reviewer_authentication_unavailable');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubAppError('invalid_reviewer_identity');
  const cancel = () => {
    void reader.cancel().catch(() => {
      // Aborted reads deny intake; cancellation cannot grant authority.
    });
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 64 * 1024) {
        await reader.cancel();
        throw new GitHubAppError('invalid_reviewer_identity');
      }
      chunks.push(part.value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new GitHubAppError('invalid_reviewer_identity');
  }
}
