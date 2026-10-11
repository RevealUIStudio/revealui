import type { PullRequestSnapshot } from './snapshot.js';
import { REVIEW_CONTRACT_SHA256 } from './trusted-review-contract.js';

export interface TrustedReviewBinding {
  version: 3;
  reviewContractSha256: string;
  repositoryId: number;
  headRepositoryId: number;
  headRepositoryFullName: string;
  pullRequest: number;
  headSha: string;
  baseSha: string;
  manifestSha256: string;
  policyVersion: string;
  model: string;
}

/** Historical diagnostic bindings preserve original immutable context and carry no clearance. */
export function validTrustedReviewBinding(value: unknown): value is TrustedReviewBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  return (
    Object.keys(binding).sort().join(',') ===
      'baseSha,headRepositoryFullName,headRepositoryId,headSha,manifestSha256,model,policyVersion,pullRequest,repositoryId,reviewContractSha256,version' &&
    binding.version === 3 &&
    binding.reviewContractSha256 === REVIEW_CONTRACT_SHA256 &&
    Number.isSafeInteger(binding.repositoryId) &&
    Number(binding.repositoryId) > 0 &&
    Number.isSafeInteger(binding.headRepositoryId) &&
    Number(binding.headRepositoryId) > 0 &&
    Number.isSafeInteger(binding.pullRequest) &&
    Number(binding.pullRequest) > 0 &&
    typeof binding.headRepositoryFullName === 'string' &&
    binding.headRepositoryFullName.length <= 200 &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(binding.headRepositoryFullName) &&
    typeof binding.headSha === 'string' &&
    /^[a-f0-9]{40,64}$/.test(binding.headSha) &&
    typeof binding.baseSha === 'string' &&
    /^[a-f0-9]{40,64}$/.test(binding.baseSha) &&
    typeof binding.manifestSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(binding.manifestSha256) &&
    typeof binding.policyVersion === 'string' &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(binding.policyVersion) &&
    typeof binding.model === 'string' &&
    /^[A-Za-z0-9._-]{1,128}$/.test(binding.model)
  );
}

/** A native App review is accepted only for the exact snapshot it evaluated. */
export function trustedReviewBinding(
  snapshot: PullRequestSnapshot,
  policyVersion: string,
  model: string,
): TrustedReviewBinding {
  return {
    version: 3,
    reviewContractSha256: REVIEW_CONTRACT_SHA256,
    repositoryId: snapshot.repositoryId,
    headRepositoryId: snapshot.headRepositoryId,
    headRepositoryFullName: snapshot.headRepositoryFullName,
    pullRequest: snapshot.pullRequest,
    headSha: snapshot.headSha,
    baseSha: snapshot.baseSha,
    manifestSha256: snapshot.manifest.sha256,
    policyVersion,
    model,
  };
}

export function matchesTrustedReviewBinding(
  body: string,
  snapshot: PullRequestSnapshot,
  policyVersion: string,
  model: string,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const expected = trustedReviewBinding(snapshot, policyVersion, model);
  const container = parsed as Record<string, unknown>;
  if (
    Object.keys(container).sort().join(',') !== 'binding,evidenceSha256,findings,summary' ||
    typeof container.evidenceSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(container.evidenceSha256) ||
    typeof container.summary !== 'string' ||
    container.summary.length > 2000 ||
    !Array.isArray(container.findings) ||
    container.findings.length > 20 ||
    container.findings.some((finding) => typeof finding !== 'string' || finding.length > 2000) ||
    typeof container.binding !== 'object' ||
    container.binding === null ||
    Array.isArray(container.binding)
  )
    return false;
  return matchesTrustedReviewBindingValue(container.binding, expected);
}

export function matchesTrustedReviewBindingValue(
  value: unknown,
  expected: TrustedReviewBinding,
): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  return (
    Object.keys(binding).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, item]) => binding[key] === item)
  );
}
