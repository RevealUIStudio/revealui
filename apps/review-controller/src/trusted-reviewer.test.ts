import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { GitHubAppClient } from './github-app.js';
import type { PullRequestSnapshot } from './snapshot.js';
import {
  buildModelInput,
  MAX_MODEL_INPUT_BYTES,
  ReviewInputTooLargeError,
  requestStructuredReview,
  TrustedReviewerWebhookHandler,
} from './trusted-reviewer.js';

const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const snapshot: PullRequestSnapshot = {
  repositoryId: 300,
  pullRequest: 7,
  state: 'open',
  draft: false,
  baseRef: 'test',
  headSha,
  headTreeSha: 'c'.repeat(40),
  baseSha,
  baseTreeSha: 'd'.repeat(40),
  manifest: { files: [], fileCount: 0, sha256: createHash('sha256').update('[]').digest('hex') },
  content: [],
  securityClassification: { classifierVersion: 'test', sensitivePaths: [] },
};

function github() {
  return {
    repositoryId: 300,
    getPullRequest: vi.fn(async () => ({
      number: 7,
      state: 'open',
      draft: false,
      head: { sha: headSha },
      base: { sha: baseSha, ref: 'test' },
    })),
    getCommitTree: vi.fn(async (sha: string) =>
      sha === headSha ? 'c'.repeat(40) : 'd'.repeat(40),
    ),
    getTree: vi.fn(async () => []),
    listPullRequestFiles: vi.fn(async () => []),
    listPullRequestReviews: vi.fn(async () => []),
    submitPullRequestReview: vi.fn(async () => 123),
  } as unknown as GitHubAppClient;
}

describe('trusted reviewer', () => {
  it('submits an exact-head native approval with base, manifest, and policy binding', async () => {
    const client = github();
    const review = vi.fn(async () => ({
      verdict: 'approve' as const,
      summary: 'No blocking findings.',
      findings: [],
    }));
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6-astra',
      },
      review,
    );
    await handler.reviewPullRequest(7);
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ headSha, baseSha }));
    expect(client.submitPullRequestReview).toHaveBeenCalledWith(
      expect.objectContaining({
        pullNumber: 7,
        commitId: headSha,
        event: 'APPROVE',
        body: JSON.stringify({
          binding: {
            version: 1,
            repositoryId: 300,
            pullRequest: 7,
            headSha,
            baseSha,
            manifestSha256: snapshot.manifest.sha256,
            policyVersion: 'review-policy-1',
            model: 'gpt-6-astra',
          },
          summary: 'No blocking findings.',
          findings: [],
        }),
      }),
    );
  });

  it('does not submit a review when the head changes during model evaluation', async () => {
    const client = github();
    let calls = 0;
    vi.mocked(client.getPullRequest).mockImplementation(async () => ({
      number: 7,
      state: 'open',
      draft: false,
      head: { sha: ++calls === 1 ? headSha : 'e'.repeat(40) },
      base: { sha: baseSha, ref: 'test' },
    }));
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6-astra',
      },
      async () => ({ verdict: 'approve', summary: 'Clean.', findings: [] }),
    );
    await expect(handler.reviewPullRequest(7)).rejects.toMatchObject({
      code: 'pull_request_changed_during_review',
    });
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'open', draft: true, baseRef: 'test' },
    { state: 'closed', draft: false, baseRef: 'test' },
    { state: 'open', draft: false, baseRef: 'main' },
  ])(
    'does not review a candidate outside ready test-targeting PRs: $state/$draft/$baseRef',
    async ({ state, draft, baseRef }) => {
      const client = github();
      vi.mocked(client.getPullRequest).mockResolvedValue({
        number: 7,
        state,
        draft,
        head: { sha: headSha },
        base: { sha: baseSha, ref: baseRef },
      });
      const review = vi.fn(async () => ({
        verdict: 'approve' as const,
        summary: 'Clean.',
        findings: [],
      }));
      const handler = new TrustedReviewerWebhookHandler(
        client,
        {
          repositoryId: 300,
          reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
          policyVersion: 'review-policy-1',
          model: 'fixture-model',
        },
        review,
      );
      await handler.reviewPullRequest(7);
      expect(review).not.toHaveBeenCalled();
      expect(client.submitPullRequestReview).not.toHaveBeenCalled();
    },
  );

  it('rejects a candidate that becomes draft during review', async () => {
    const client = github();
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'fixture-model',
      },
      async () => {
        vi.mocked(client.getPullRequest).mockResolvedValue({
          number: 7,
          state: 'open',
          draft: true,
          head: { sha: headSha },
          base: { sha: baseSha, ref: 'test' },
        });
        return { verdict: 'approve', summary: 'Clean.', findings: [] };
      },
    );
    await expect(handler.reviewPullRequest(7)).rejects.toMatchObject({
      code: 'pull_request_changed_during_review',
    });
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });

  it('fails closed on incomplete or refused model responses', async () => {
    const result = (status: string, content: unknown[]) =>
      Response.json({
        status,
        output: [{ type: 'message', content }],
      });
    const fetchImpl = vi.fn(async () =>
      result('incomplete', [
        {
          type: 'output_text',
          text: '{"verdict":"approve","summary":"ok","findings":[]}',
        },
      ]),
    ) as unknown as typeof fetch;
    await expect(
      requestStructuredReview({
        snapshot,
        apiKey: 'test-key',
        model: 'gpt-6-astra',
        policyVersion: 'review-policy-1',
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'incomplete_model_response' });
    vi.mocked(fetchImpl).mockResolvedValueOnce(
      result('completed', [{ type: 'refusal', refusal: 'no' }]),
    );
    await expect(
      requestStructuredReview({
        snapshot,
        apiKey: 'test-key',
        model: 'gpt-6-astra',
        policyVersion: 'review-policy-1',
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'model_review_refused' });
    const request = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]?.[1]?.body));
    expect(request).toMatchObject({ store: false, text: { format: { strict: true } } });
    expect(request.tools).toBeUndefined();
  });
});

describe('trusted reviewer input size', () => {
  const config = {
    repositoryId: 300,
    reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
    policyVersion: 'review-policy-1',
    model: 'gpt-6-astra',
  };
  const big = 'x'.repeat(MAX_MODEL_INPUT_BYTES + 10);
  const entry = (path: string, side: 'base' | 'head', text: string) => ({
    path,
    side,
    blobSha: side === 'base' ? 'e'.repeat(40) : 'f'.repeat(40),
    sha256: '0'.repeat(64),
    text,
  });

  it('marks an oversize pull request as needing an owner receipt, never approving it', async () => {
    const client = github();
    const handler = new TrustedReviewerWebhookHandler(client, config, async () => {
      throw new ReviewInputTooLargeError(600000, MAX_MODEL_INPUT_BYTES);
    });
    await handler.reviewPullRequest(7);
    expect(client.submitPullRequestReview).toHaveBeenCalledTimes(1);
    const call = vi.mocked(client.submitPullRequestReview).mock.calls[0]![0];
    expect(call.event).toBe('REQUEST_CHANGES');
    expect(call.commitId).toBe(headSha);
    const body = JSON.parse(call.body);
    expect(body.findings[0]).toContain('owner_receipt_required');
    expect(body.summary).toContain('600000 bytes');
    expect(body.binding.headSha).toBe(headSha);
  });

  it('still fails other review errors instead of posting a review', async () => {
    const client = github();
    const handler = new TrustedReviewerWebhookHandler(client, config, async () => {
      throw new Error('model down');
    });
    await expect(handler.reviewPullRequest(7)).rejects.toThrow('model down');
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });

  it('sends lockfiles as diffs so a small lockfile change fits the cap', () => {
    const lines = Array.from(
      { length: 12000 },
      (_, n) => `  /pkg-${n}@1.0.0: { resolution: sha512-${n} }`,
    );
    const base = lines.join('\n');
    const head = base.replace('/pkg-7@1.0.0', '/pkg-7@1.0.1');
    const withLock = {
      ...snapshot,
      content: [entry('pnpm-lock.yaml', 'base', base), entry('pnpm-lock.yaml', 'head', head)],
    };
    expect(Buffer.byteLength(base) * 2).toBeGreaterThan(MAX_MODEL_INPUT_BYTES);
    const input = buildModelInput(withLock, config.policyVersion, config.model);
    expect(input.bytes).toBeLessThan(MAX_MODEL_INPUT_BYTES);
    expect(input.text).toContain('lockfileDiffs');
    expect(input.text).toContain('+  /pkg-7@1.0.1');
  });

  it('reports the size and refuses before any model call when still oversize', async () => {
    const fetchImpl = vi.fn();
    const sizes: number[] = [];
    await expect(
      requestStructuredReview({
        snapshot: { ...snapshot, content: [entry('big.ts', 'head', big)] },
        apiKey: 'k',
        model: config.model,
        policyVersion: config.policyVersion,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        onInputSize: (bytes) => sizes.push(bytes),
      }),
    ).rejects.toBeInstanceOf(ReviewInputTooLargeError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sizes[0]).toBeGreaterThan(MAX_MODEL_INPUT_BYTES);
  });
});
