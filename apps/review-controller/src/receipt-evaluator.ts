import { createHash } from 'node:crypto';
import type {
  ReviewReceiptContext,
  ReviewReceiptEnvelope,
  ReviewWorkflowRun,
} from '@revealui/security/review-receipt';
import { resolveReviewRequiredChecks } from '@revealui/security/review-receipt';
import { GitHubAppError, type GitHubCheckRun } from './github-app.js';
import { signCandidateReceipt } from './receipt-builder.js';
import type { ReceiptPolicy } from './receipt-policy.js';
import type { ReviewEvidence } from './reviewer.js';
import type { PullRequestSnapshot } from './snapshot.js';
import {
  matchesTrustedReviewBindingValue,
  trustedReviewBinding,
} from './trusted-review-binding.js';

export type ReceiptEvaluation =
  | { status: 'ineligible'; evaluatedAt: string; reason: string }
  | {
      status: 'eligible';
      evaluatedAt: string;
      receiptId: string;
      envelopeSha256: string;
      envelope: ReviewReceiptEnvelope;
    };

export type ReceiptEvaluationMetadata =
  | Extract<ReceiptEvaluation, { status: 'ineligible' }>
  | Omit<Extract<ReceiptEvaluation, { status: 'eligible' }>, 'envelope'>;

export async function evaluateReceiptShadow(input: {
  policy: ReceiptPolicy;
  snapshot: PullRequestSnapshot;
  checkRuns: readonly GitHubCheckRun[];
  workflowRuns: readonly ReviewWorkflowRun[];
  reviewEvidence: ReviewEvidence;
  getFreshMergeCandidate: (
    snapshot: PullRequestSnapshot,
  ) => Promise<{ mergeCommitSha: string; treeSha: string }>;
  now?: Date;
}): Promise<ReceiptEvaluation> {
  const now = input.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error('invalid receipt evaluation clock');
  const ineligible = (reason: string): ReceiptEvaluation => ({
    status: 'ineligible',
    evaluatedAt: now.toISOString(),
    reason,
  });
  if (input.policy.mode === 'publish' && !input.policy.trustedReviewer)
    return ineligible('trusted_reviewer_required_for_publication');
  if (input.reviewEvidence.status !== 'observed') return ineligible('codex_review_not_observed');
  const review = input.reviewEvidence.review;
  if (
    review.receiptReview?.verdict !== 'approve' ||
    review.reviewedHeadSha !== input.snapshot.headSha ||
    review.currentHeadSha !== input.snapshot.headSha ||
    review.receiptReview.revisionSha !== input.snapshot.headSha
  )
    return ineligible('codex_review_not_approving');
  const trusted = input.policy.trustedReviewer;
  if (
    input.policy.mode === 'publish' &&
    (review.provider !== 'trusted-reviewer-app' ||
      review.receiptReview?.system !== 'openai-api-trusted-reviewer-app' ||
      !/^[a-f0-9]{64}$/.test(review.privateEvidenceSha256 ?? ''))
  )
    return ineligible('trusted_private_review_evidence_required_for_publication');
  if (
    trusted &&
    (review.provider !== 'trusted-reviewer-app' ||
      review.reviewerLogin !== trusted.login ||
      review.reviewerId !== trusted.id ||
      !matchesTrustedReviewBindingValue(
        review.trustedReviewBinding,
        trustedReviewBinding(input.snapshot, trusted.policyVersion, trusted.model),
      ))
  )
    return ineligible('trusted_review_binding_mismatch');

  let mergeCandidate: { mergeCommitSha: string; treeSha: string };
  try {
    mergeCandidate = await input.getFreshMergeCandidate(input.snapshot);
  } catch (error) {
    if (
      error instanceof GitHubAppError &&
      ['merge_candidate_pull_request_changed', 'merge_candidate_unavailable'].includes(error.code)
    )
      return ineligible(error.code);
    throw error;
  }
  const mergeCandidateTreeSha = mergeCandidate.treeSha;
  const resolved = resolveReviewRequiredChecks({
    selectors: input.policy.requiredChecks,
    checkRuns: input.checkRuns,
    workflowRuns: input.workflowRuns,
    repositoryId: input.snapshot.repositoryId,
    headRepositoryId: input.snapshot.headRepositoryId,
    headSha: input.snapshot.headSha,
    baseSha: input.snapshot.baseSha,
    pullRequest: input.snapshot.pullRequest,
    mergeCandidateSha: mergeCandidate.mergeCommitSha,
    mergeCandidateTreeSha,
    changedFiles: input.snapshot.manifest.files.flatMap((file) =>
      file.previousPath ? [file.path, file.previousPath] : [file.path],
    ),
  });
  if (!resolved.ok) return ineligible(resolved.reason);
  const requiredChecks: ReviewReceiptContext['requiredChecks'][number][] = resolved.checks.map(
    (run) => ({
      name: run.name,
      appId: run.app.id,
      checkRunId: run.id,
      checkSuiteId: run.check_suite.id,
    }),
  );
  const expected: ReviewReceiptContext = {
    repositoryId: input.snapshot.repositoryId,
    repositoryFullName: input.policy.repositoryFullName,
    headRepositoryId: input.snapshot.headRepositoryId,
    headRepositoryFullName: input.snapshot.headRepositoryFullName,
    pullRequest: input.snapshot.pullRequest,
    headSha: input.snapshot.headSha,
    headTreeSha: input.snapshot.headTreeSha,
    baseSha: input.snapshot.baseSha,
    baseTreeSha: input.snapshot.baseTreeSha,
    mergeCandidateTreeSha,
    manifestSha256: input.snapshot.manifest.sha256,
    policyVersion: input.policy.version,
    classifierVersion: input.snapshot.securityClassification.classifierVersion,
    requiredChecks,
    minimumIndependentReviews: 1,
    maxReceiptLifetimeMs: input.policy.maxLifetimeMs,
    now,
  };

  try {
    const envelope = signCandidateReceipt({
      keyId: input.policy.keyId,
      privateKey: input.policy.privateKey,
      expected,
      snapshot: input.snapshot,
      mergeCandidateTreeSha,
      checkRuns: input.checkRuns,
      reviews: [review],
    });
    const envelopeSha256 = createHash('sha256')
      .update(JSON.stringify(envelope), 'utf8')
      .digest('hex');
    return {
      status: 'eligible',
      evaluatedAt: now.toISOString(),
      receiptId: envelope.receipt.receiptId,
      envelopeSha256,
      envelope,
    };
  } catch (error) {
    if (error instanceof GitHubAppError && error.code.startsWith('receipt_'))
      return ineligible(error.code);
    throw error;
  }
}
