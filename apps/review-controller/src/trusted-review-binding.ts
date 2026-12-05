import { coverageMatchesPlan, type IntegrationReport, planReviewChunks } from './review-chunks.js';
import type { PullRequestSnapshot } from './snapshot.js';

export interface TrustedReviewBinding {
  version: 1;
  repositoryId: number;
  pullRequest: number;
  headSha: string;
  baseSha: string;
  manifestSha256: string;
  policyVersion: string;
  model: string;
}

/** A native App review is accepted only for the exact snapshot it evaluated. */
export function trustedReviewBinding(
  snapshot: PullRequestSnapshot,
  policyVersion: string,
  model: string,
): TrustedReviewBinding {
  return {
    version: 1,
    repositoryId: snapshot.repositoryId,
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
  let plan: ReturnType<typeof planReviewChunks>;
  try {
    plan = planReviewChunks({ snapshot, binding: expected });
  } catch {
    return false;
  }
  const keys = Object.keys(container).sort().join(',');
  if (
    keys !==
      (plan.mode === 'chunked'
        ? 'binding,coverage,findings,integration,summary'
        : 'binding,findings,summary') ||
    (plan.mode === 'chunked' &&
      !(plan.integration && integrationReportMatches(container.integration, plan.integration))) ||
    typeof container.summary !== 'string' ||
    container.summary.length > 2000 ||
    !Array.isArray(container.findings) ||
    container.findings.length > 20 ||
    container.findings.some((finding) => typeof finding !== 'string' || finding.length > 2000) ||
    typeof container.binding !== 'object' ||
    container.binding === null ||
    Array.isArray(container.binding) ||
    (plan.mode === 'chunked' && !coverageMatchesPlan(container.coverage, plan.coverage))
  )
    return false;
  const value = container.binding as Record<string, unknown>;
  return (
    Object.keys(value).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, item]) => value[key] === item)
  );
}

function integrationReportMatches(value: unknown, expected: IntegrationReport): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const report = value as Record<string, unknown>;
  const keys = Object.keys(report);
  if (
    keys.length !== 3 ||
    !keys.includes('tier') ||
    !keys.includes('indexedPaths') ||
    !keys.includes('indexVersion')
  ) {
    return false;
  }
  if (report.tier !== expected.tier || report.indexVersion !== expected.indexVersion) return false;
  if (
    !Array.isArray(report.indexedPaths) ||
    report.indexedPaths.length !== expected.indexedPaths.length
  ) {
    return false;
  }
  return report.indexedPaths.every((path, index) => path === expected.indexedPaths[index]);
}
