import type { GitHubAppClient } from './github-app.js';
import { GitHubAppError } from './github-app.js';
import {
  type PrivateReviewEvidence,
  privateReviewEvidence,
  reviewEvidenceSha256,
  validPrivateReviewDecision,
} from './review-evidence.js';
import type { PullRequestSnapshot } from './snapshot.js';
import {
  matchesTrustedReviewBindingValue,
  trustedReviewBinding,
} from './trusted-review-binding.js';
import type { PrivateReviewOutcome } from './trusted-reviewer.js';

/** Private evidence travels only to the protected controller origin using reviewer App auth. */
export class ReviewEvidenceClient {
  private readonly origin: string;
  constructor(
    url: string,
    private readonly github: Pick<GitHubAppClient, 'createReviewerAuthenticationToken'>,
    private readonly policyVersion: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const target = new URL(url);
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      target.pathname !== '/'
    )
      throw new GitHubAppError('invalid_review_controller_origin');
    this.origin = target.origin;
  }
  async persist(snapshot: PullRequestSnapshot, decision: PrivateReviewOutcome): Promise<string> {
    const evidence = privateReviewEvidence(snapshot, decision, this.policyVersion, this.model);
    const digest = reviewEvidenceSha256(evidence);
    const response = await this.request('/review/evidence/submit', evidence);
    if (response.status !== 201) throw new GitHubAppError('review_evidence_storage_unavailable');
    const acknowledgement = (await boundedJson(response)) as { evidenceSha256?: unknown };
    if (
      !acknowledgement ||
      Object.keys(acknowledgement).join(',') !== 'evidenceSha256' ||
      acknowledgement.evidenceSha256 !== digest
    )
      throw new GitHubAppError('review_evidence_acknowledgement_mismatch');
    return digest;
  }
  async verify(digest: string, snapshot: PullRequestSnapshot): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/.test(digest)) return false;
    const response = await this.request(`/review/evidence/${digest}`);
    if (response.status === 404) return false;
    if (!response.ok) throw new GitHubAppError('review_evidence_storage_unavailable');
    const evidence = (await boundedJson(response)) as PrivateReviewEvidence;
    return Boolean(
      evidence &&
        Object.keys(evidence).sort().join(',') === 'binding,decision' &&
        validPrivateReviewDecision(evidence.decision) &&
        reviewEvidenceSha256(evidence) === digest &&
        matchesTrustedReviewBindingValue(
          evidence.binding,
          trustedReviewBinding(snapshot, this.policyVersion, this.model),
        ),
    );
  }
  private async request(path: string, evidence?: PrivateReviewEvidence): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.origin}${path}`, {
        method: evidence ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${this.github.createReviewerAuthenticationToken()}`,
          'content-type': 'application/json',
        },
        ...(evidence ? { body: JSON.stringify(evidence) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new GitHubAppError('review_evidence_storage_unavailable');
    }
  }
}
async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubAppError('invalid_review_evidence_response');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1024 * 1024) {
        await reader.cancel();
        throw new GitHubAppError('invalid_review_evidence_response');
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new GitHubAppError('invalid_review_evidence_response');
  }
}
