import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { type GitHubAppClient, GitHubAppError } from './github-app.js';
import type { PullRequestSnapshot } from './snapshot.js';
import { matchesTrustedReviewBinding, trustedReviewBinding } from './trusted-review-binding.js';
import { REVIEW_CONTRACT_SHA256 } from './trusted-review-contract.js';
import {
  requestStructuredReview,
  StructuredReviewHoldError,
  TrustedReviewerWebhookHandler,
} from './trusted-reviewer.js';

const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const snapshot: PullRequestSnapshot = {
  repositoryId: 300,
  headRepositoryId: 300,
  headRepositoryFullName: 'RevealUIStudio/revealui',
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
    headRepositoryId: 300,
    headRepositoryFullName: 'RevealUIStudio/revealui',
    getPullRequest: vi.fn(async () => ({
      number: 7,
      changed_files: 0,
      state: 'open',
      draft: false,
      head: { sha: headSha, repo: { id: 300, full_name: 'RevealUIStudio/revealui' } },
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
        model: 'gpt-6.1-sol',
      },
      review,
      async () => 'f'.repeat(64),
    );
    await handler.reviewPullRequest(7);
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ headSha, baseSha }));
    expect(client.submitPullRequestReview).toHaveBeenCalledWith(
      expect.objectContaining({
        pullNumber: 7,
        commitId: headSha,
        event: 'APPROVE',
        body: JSON.stringify({
          evidenceSha256: 'f'.repeat(64),
          binding: {
            version: 3,
            reviewContractSha256: REVIEW_CONTRACT_SHA256,
            repositoryId: 300,
            headRepositoryId: 300,
            headRepositoryFullName: 'RevealUIStudio/revealui',
            pullRequest: 7,
            headSha,
            baseSha,
            manifestSha256: snapshot.manifest.sha256,
            policyVersion: 'review-policy-1',
            model: 'gpt-6.1-sol',
          },
          summary: 'Trusted review completed. <!-- guardrail2-verdict: APPROVE -->',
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
      changed_files: 0,
      state: 'open',
      draft: false,
      head: {
        sha: ++calls <= 2 ? headSha : 'e'.repeat(40),
        repo: { id: 300, full_name: 'RevealUIStudio/revealui' },
      },
      base: { sha: baseSha, ref: 'test' },
    }));
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      async () => ({ verdict: 'approve', summary: 'Clean.', findings: [] }),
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
        apiKey: 'sk-synthetic-test-key-not-live',
        projectId: 'proj_synthetic123456',
        model: 'gpt-6.1-sol',
        policyVersion: 'review-policy-1',
        fetchImpl: withTokenCount(fetchImpl),
      }),
    ).rejects.toMatchObject({ code: 'incomplete_model_response' });
    vi.mocked(fetchImpl).mockResolvedValueOnce(
      result('completed', [{ type: 'refusal', refusal: 'no' }]),
    );
    await expect(
      requestStructuredReview({
        snapshot,
        apiKey: 'sk-synthetic-test-key-not-live',
        projectId: 'proj_synthetic123456',
        model: 'gpt-6.1-sol',
        policyVersion: 'review-policy-1',
        fetchImpl: withTokenCount(fetchImpl),
      }),
    ).rejects.toMatchObject({ code: 'model_review_refused' });
    const request = JSON.parse(String(vi.mocked(fetchImpl).mock.calls[0]?.[1]?.body));
    expect(request).toMatchObject({ store: false, text: { format: { strict: true } } });
    expect(request).toMatchObject({ tools: [], tool_choice: 'none' });
  });
});

function modelResponse(decision: unknown, extra: unknown[] = []) {
  return Response.json({
    status: 'completed',
    output: [
      ...extra,
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(decision) }] },
    ],
  });
}
function assessment(overrides: Record<string, unknown> = {}) {
  return {
    verdict: 'approve',
    summary: 'Reviewed.',
    findings: [],
    confidence: 0.95,
    needs: [],
    checklist: Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        String(i + 1),
        'Assessed against the supplied base and head.',
      ]),
    ),
    ...overrides,
  };
}
// This stub verifies transport wiring; its token count is synthetic, never quality evidence.
function withTokenCount(generation: typeof fetch): typeof fetch {
  return async (url, init) =>
    String(url).endsWith('/responses/input_tokens')
      ? Response.json({ object: 'response.input_tokens', input_tokens: 1000 })
      : generation(url, init);
}
function evaluate(fetchImpl: typeof fetch) {
  return requestStructuredReview({
    snapshot,
    apiKey: 'sk-synthetic-test-key-not-live',
    projectId: 'proj_synthetic123456',
    model: 'gpt-6.1-sol',
    policyVersion: 'review-policy-1',
    fetchImpl: withTokenCount(fetchImpl),
  });
}
describe('trusted review quality contract', () => {
  it('requires three distinct fresh review lenses before approval', async () => {
    const transport = vi.fn(async () => modelResponse(assessment())) as unknown as typeof fetch;
    await expect(evaluate(transport)).resolves.toMatchObject({ verdict: 'approve', findings: [] });
    expect(transport).toHaveBeenCalledTimes(3);
    const requests = vi
      .mocked(transport)
      .mock.calls.map((call) => JSON.parse(String(call[1]?.body)));
    expect(new Set(requests.map((request) => request.instructions)).size).toBe(3);
    for (const request of requests)
      expect(request).toMatchObject({ tools: [], tool_choice: 'none', store: false });
  });
  it.each([
    { verdict: 'approve', summary: 'ok', findings: [] },
    assessment({ confidence: 0.4 }),
    assessment({ needs: ['Missing dependency context'] }),
    assessment({ checklist: { '1': 'Only one item assessed.' } }),
  ])('cannot approve an incomplete assessment: %j', async (decision) => {
    const transport = vi.fn(async () => modelResponse(decision)) as unknown as typeof fetch;
    await expect(evaluate(transport)).rejects.toBeDefined();
  });
  it('retains a rejection without resampling it into approval', async () => {
    const transport = vi.fn(async () =>
      modelResponse(assessment({ verdict: 'request_changes', findings: ['Private finding.'] })),
    ) as unknown as typeof fetch;
    await expect(evaluate(transport)).resolves.toMatchObject({ verdict: 'request_changes' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('rejects unexpected provider tool output even alongside an approval', async () => {
    const transport = vi.fn(async () =>
      modelResponse(assessment(), [{ type: 'function_call', name: 'shell' }]),
    ) as unknown as typeof fetch;
    await expect(evaluate(transport)).rejects.toBeDefined();
  });
  it('does not review draft pull requests', async () => {
    const client = github();
    vi.mocked(client.getPullRequest).mockResolvedValue({
      number: 7,
      changed_files: 0,
      state: 'open',
      draft: true,
      head: { sha: headSha, repo: { id: 300, full_name: 'RevealUIStudio/revealui' } },
      base: { sha: baseSha, ref: 'test' },
    });
    const review = vi.fn(async () => ({
      verdict: 'approve' as const,
      summary: 'Clean.',
      findings: [],
    }));
    await new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      review,
      async () => 'f'.repeat(64),
    ).reviewPullRequest(7);
    expect(review).not.toHaveBeenCalled();
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });
  it('keeps model findings and source details out of public reviews', async () => {
    const client = github();
    await new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      async () => ({
        verdict: 'request_changes',
        summary: 'PRIVATE-SOURCE-DETAIL',
        findings: ['PRIVATE-REPRODUCTION'],
      }),
      async () => 'f'.repeat(64),
    ).reviewPullRequest(7);
    const submitted = vi.mocked(client.submitPullRequestReview).mock.calls[0]?.[0];
    expect(submitted?.event).toBe('REQUEST_CHANGES');
    expect(submitted?.body).not.toContain('PRIVATE');
    expect(submitted?.body).toContain('<!-- guardrail2-verdict: REQUEST-CHANGES -->');
  });
});

describe('trusted review freshness and uncertainty', () => {
  it('allows bounded uncertainty recovery without sharing conversation state', async () => {
    const transport = vi.fn(async () => modelResponse(assessment())) as unknown as typeof fetch;
    vi.mocked(transport).mockResolvedValueOnce(
      modelResponse(assessment({ verdict: 'uncertain', needs: ['Context unclear'] })),
    );
    await expect(evaluate(transport)).resolves.toMatchObject({ verdict: 'approve' });
    expect(transport).toHaveBeenCalledTimes(4);
    for (const call of vi.mocked(transport).mock.calls)
      expect(JSON.parse(String(call[1]?.body))).not.toHaveProperty('previous_response_id');
  });
  it('caps uncertainty at three attempts without starting later lenses', async () => {
    const transport = vi.fn(async () =>
      modelResponse(assessment({ verdict: 'uncertain' })),
    ) as unknown as typeof fetch;
    await expect(evaluate(transport)).rejects.toMatchObject({ code: 'review_model_uncertain' });
    expect(transport).toHaveBeenCalledTimes(3);
  });
  it('vetoes findings even if the model labels its verdict approve', async () => {
    const transport = vi.fn(async () =>
      modelResponse(assessment({ findings: ['Blocking finding'] })),
    ) as unknown as typeof fetch;
    await expect(evaluate(transport)).resolves.toMatchObject({ verdict: 'request_changes' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('invalidates approvals bound to a previous review contract', () => {
    const binding = trustedReviewBinding(snapshot, 'review-policy-1', 'gpt-6.1-sol');
    const body = (value: unknown) =>
      JSON.stringify({
        binding: value,
        evidenceSha256: 'f'.repeat(64),
        summary: 'Completed.',
        findings: [],
      });
    expect(
      matchesTrustedReviewBinding(body(binding), snapshot, 'review-policy-1', 'gpt-6.1-sol'),
    ).toBe(true);
    expect(
      matchesTrustedReviewBinding(
        body({ ...binding, reviewContractSha256: '0'.repeat(64) }),
        snapshot,
        'review-policy-1',
        'gpt-6.1-sol',
      ),
    ).toBe(false);
    expect(
      matchesTrustedReviewBinding(
        body({ ...binding, version: 1 }),
        snapshot,
        'review-policy-1',
        'gpt-6.1-sol',
      ),
    ).toBe(false);
  });
  it('does not approve a pull request that becomes draft while being reviewed', async () => {
    const client = github();
    let calls = 0;
    vi.mocked(client.getPullRequest).mockImplementation(async () => ({
      number: 7,
      changed_files: 0,
      state: 'open',
      draft: ++calls > 2,
      head: { sha: headSha, repo: { id: 300, full_name: 'RevealUIStudio/revealui' } },
      base: { sha: baseSha, ref: 'test' },
    }));
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      async () => ({ verdict: 'approve', summary: 'Completed.', findings: [] }),
      async () => 'f'.repeat(64),
    );
    await expect(handler.reviewPullRequest(7)).rejects.toMatchObject({
      code: 'pull_request_changed_during_review',
    });
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });
});

describe('trusted reviewer transport boundaries', () => {
  it.each([
    assessment({ unexpected: true }),
    assessment({ confidence: Number.POSITIVE_INFINITY }),
    assessment({
      checklist: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(i + 1), ' '])),
    }),
    assessment({ needs: [' '] }),
  ])('rejects malformed assessment structure: %j', async (decision) => {
    const transport = vi.fn(async () => modelResponse(decision)) as unknown as typeof fetch;
    await expect(evaluate(transport)).rejects.toMatchObject({ code: 'invalid_model_review' });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('bounds response bytes while reading and cancels the oversized stream', async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65 * 1024));
        },
        cancel,
      }),
    );
    const transport = vi.fn(async () => response) as unknown as typeof fetch;
    await expect(evaluate(transport)).rejects.toMatchObject({
      code: 'review_model_response_limit',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it.each([401, 429, 503])(
    'fails closed on provider HTTP %i without verdict resampling',
    async (status) => {
      const transport = vi.fn(async () => new Response('', { status })) as unknown as typeof fetch;
      await expect(evaluate(transport)).rejects.toMatchObject({
        code: `review_model_http_${status}`,
      });
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );
  it('rejects unknown message content instead of ignoring it', async () => {
    const transport = vi.fn(async () =>
      Response.json({
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              { type: 'unknown' },
              { type: 'output_text', text: JSON.stringify(assessment()) },
            ],
          },
        ],
      }),
    ) as unknown as typeof fetch;
    await expect(evaluate(transport)).rejects.toMatchObject({ code: 'unexpected_model_output' });
  });
  it('retains a veto in the second lens without running the third', async () => {
    const transport = vi.fn(async () => modelResponse(assessment())) as unknown as typeof fetch;
    vi.mocked(transport)
      .mockResolvedValueOnce(modelResponse(assessment()))
      .mockResolvedValueOnce(modelResponse(assessment({ verdict: 'request_changes' })));
    await expect(evaluate(transport)).resolves.toMatchObject({ verdict: 'request_changes' });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('trusted reviewer credential validation', () => {
  it.each([
    'label\nsk-synthetic-test-key-not-live',
    'sk-too-short',
    'sk-synthetic key-with-spaces',
    '',
    'sk-synthetic-test-key-not-live\n',
  ])('rejects malformed credential before building headers: %j', async (apiKey) => {
    const transport = vi.fn() as unknown as typeof fetch;
    await expect(
      requestStructuredReview({
        snapshot,
        apiKey,
        projectId: 'proj_synthetic123456',
        model: 'gpt-6.1-sol',
        policyVersion: 'review-policy-1',
        fetchImpl: transport,
      }),
    ).rejects.toMatchObject({ code: 'invalid_model_configuration' });
    expect(transport).not.toHaveBeenCalled();
  });
  it('requires an explicitly scoped API project', async () => {
    const transport = vi.fn() as unknown as typeof fetch;
    await expect(
      requestStructuredReview({
        snapshot,
        apiKey: 'sk-synthetic-test-key-not-live',
        projectId: '',
        model: 'gpt-6.1-sol',
        policyVersion: 'review-policy-1',
        fetchImpl: transport,
      }),
    ).rejects.toMatchObject({ code: 'invalid_model_configuration' });
    expect(transport).not.toHaveBeenCalled();
  });
  it('pins the approved project header without including credentials in model input', async () => {
    const transport = vi.fn(async () => modelResponse(assessment())) as unknown as typeof fetch;
    await evaluate(transport);
    const options = vi.mocked(transport).mock.calls[0]?.[1];
    expect(options?.headers).toMatchObject({ 'OpenAI-Project': 'proj_synthetic123456' });
    expect(options?.body).not.toContain('sk-synthetic-test-key-not-live');
  });
});

describe('private unfinished reviewer evidence', () => {
  it('retains exhausted uncertainty needs and all validated attempts in a coded HOLD', async () => {
    const transport = vi.fn(async () =>
      modelResponse(
        assessment({ verdict: 'uncertain', needs: ['Private missing tenant context.'] }),
      ),
    ) as unknown as typeof fetch;
    const error = await evaluate(transport).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(StructuredReviewHoldError);
    expect(error).toMatchObject({
      code: 'review_model_uncertain',
      outcome: {
        verdict: 'hold',
        reason: 'review_model_uncertain',
        assessments: expect.arrayContaining([
          expect.objectContaining({
            assessment: expect.objectContaining({ needs: ['Private missing tenant context.'] }),
          }),
        ]),
      },
    });
    expect((error as StructuredReviewHoldError).outcome.assessments).toHaveLength(3);
  });
  it('retains validated earlier lenses and uncertain needs when a later provider request fails', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(modelResponse(assessment()))
      .mockResolvedValueOnce(
        modelResponse(
          assessment({ verdict: 'uncertain', needs: ['Private caller context needed.'] }),
        ),
      )
      .mockRejectedValueOnce(new Error('Sensitive provider credential diagnostic.'));
    const error = await evaluate(transport).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(StructuredReviewHoldError);
    expect((error as StructuredReviewHoldError).outcome).toMatchObject({
      verdict: 'hold',
      reason: 'review_model_unavailable',
    });
    expect((error as StructuredReviewHoldError).outcome.assessments).toHaveLength(2);
    expect((error as StructuredReviewHoldError).outcome.assessments[1]?.assessment.needs).toEqual([
      'Private caller context needed.',
    ]);
    expect(JSON.stringify((error as StructuredReviewHoldError).outcome)).not.toContain(
      'Sensitive provider',
    );
  });
  it('persists private HOLD evidence before rethrowing uncertainty without publishing a native verdict', async () => {
    const client = github();
    const transport = vi.fn(async () =>
      modelResponse(assessment({ verdict: 'uncertain', needs: ['Private missing context.'] })),
    ) as unknown as typeof fetch;
    const persist = vi.fn(async () => 'f'.repeat(64));
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      () => evaluate(transport),
      persist,
    );
    await expect(handler.reviewPullRequest(7)).rejects.toMatchObject({
      code: 'review_model_uncertain',
    });
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ headSha }),
      expect.objectContaining({
        verdict: 'hold',
        reason: 'review_model_uncertain',
        assessments: expect.any(Array),
      }),
    );
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });
  it('does not publish approval or rejection when private HOLD storage is unavailable', async () => {
    const client = github();
    const transport = vi.fn(async () => {
      throw new Error('Provider unavailable.');
    }) as unknown as typeof fetch;
    const persist = vi.fn(async () => {
      throw new GitHubAppError('review_evidence_storage_unavailable');
    });
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      () => evaluate(transport),
      persist,
    );
    await expect(handler.reviewPullRequest(7)).rejects.toMatchObject({
      code: 'review_evidence_storage_unavailable',
    });
    expect(persist).toHaveBeenCalledWith(expect.any(Object), {
      verdict: 'hold',
      reason: 'review_model_unavailable',
      assessments: [],
    });
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
  });
});

describe('held execution recovery', () => {
  it('allows a fresh same-head review after a transient HOLD without creating an absorbing rejection', async () => {
    const client = github();
    const transport = vi.fn(async () => modelResponse(assessment()));
    transport.mockResolvedValueOnce(new Response('', { status: 503 }));
    const persist = vi.fn(async () => 'f'.repeat(64));
    const handler = new TrustedReviewerWebhookHandler(
      client,
      {
        repositoryId: 300,
        reviewer: { id: 90211, login: 'revealui-reviewer[bot]' },
        policyVersion: 'review-policy-1',
        model: 'gpt-6.1-sol',
      },
      () => evaluate(transport),
      persist,
    );
    await expect(handler.reviewPullRequest(7)).rejects.toMatchObject({
      code: 'review_model_http_503',
    });
    expect(client.submitPullRequestReview).not.toHaveBeenCalled();
    await handler.reviewPullRequest(7);
    expect(persist).toHaveBeenNthCalledWith(1, expect.any(Object), {
      verdict: 'hold',
      reason: 'review_model_http_503',
      assessments: [],
    });
    expect(persist).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      expect.objectContaining({ verdict: 'approve' }),
    );
    expect(client.submitPullRequestReview).toHaveBeenCalledOnce();
    expect(client.submitPullRequestReview).toHaveBeenCalledWith(
      expect.objectContaining({ commitId: headSha, event: 'APPROVE' }),
    );
  });
});

describe('complete context token preflight', () => {
  function run(
    fetchImpl: typeof fetch,
    overrides: Partial<Parameters<typeof requestStructuredReview>[0]> = {},
  ) {
    return requestStructuredReview({
      snapshot,
      apiKey: 'sk-synthetic-test-key-not-live',
      projectId: 'proj_synthetic123456',
      model: 'gpt-6.1-sol',
      policyVersion: 'review-policy-1',
      fetchImpl,
      ...overrides,
    });
  }
  it('sends every byte of a context above the former cap to each count and all three independent lenses', async () => {
    const files = Array.from({ length: 7 }, (_, index) => ({
      path: `changed-${index}.ts`,
      status: 'modified' as const,
      additions: 1,
      deletions: 1,
      changes: 2,
    }));
    const content = files.flatMap(({ path }, index) =>
      (['base', 'head'] as const).map((side) => ({
        path,
        side,
        blobSha: headSha,
        sha256: 'f'.repeat(64),
        text: `${path}:${side}:start\n${'x'.repeat(index === 6 ? 550_000 : 1000)}\n${path}:${side}:end`,
      })),
    );
    const complete = {
      ...snapshot,
      manifest: { ...snapshot.manifest, files, fileCount: 7 },
      content,
    };
    const calls: { url: string; body: Record<string, unknown>; init: RequestInit | undefined }[] =
      [];
    const transport: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)), init });
      return String(url).endsWith('/input_tokens')
        ? Response.json({ object: 'response.input_tokens', input_tokens: 1000 })
        : modelResponse(assessment());
    };
    await expect(run(transport, { snapshot: complete })).resolves.toMatchObject({
      verdict: 'approve',
    });
    expect(calls).toHaveLength(6);
    const expected = JSON.stringify({
      binding: trustedReviewBinding(complete, 'review-policy-1', 'gpt-6.1-sol'),
      files,
      content,
    });
    expect(Buffer.byteLength(expected)).toBeGreaterThan(512 * 1024);
    for (let lens = 0; lens < 3; lens++) {
      const count = calls[lens * 2];
      const generation = calls[lens * 2 + 1];
      expect(count?.url).toBe('https://api.openai.com/v1/responses/input_tokens');
      expect(generation?.url).toBe('https://api.openai.com/v1/responses');
      expect(count?.body.input).toBe(expected);
      expect(generation?.body.input).toBe(expected);
      const { store, max_output_tokens, ...generationContext } = generation?.body ?? {};
      expect(store).toBe(false);
      expect(max_output_tokens).toBe(32768);
      expect(generationContext).toEqual(count?.body);
      expect(count?.body).toMatchObject({
        tools: [],
        tool_choice: 'none',
        truncation: 'disabled',
        reasoning: { effort: 'high' },
      });
      for (const call of [count, generation]) {
        expect(call?.init).toMatchObject({
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: 'Bearer sk-synthetic-test-key-not-live',
            'OpenAI-Project': 'proj_synthetic123456',
          },
        });
        expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
      }
    }
    expect(
      new Set(calls.filter((_, i) => i % 2 === 0).map((call) => call.body.instructions)).size,
    ).toBe(3);
  });

  it.each([524288, 524289])(
    'enforces the exact provider input token boundary at %i',
    async (tokens) => {
      let generated = 0;
      const transport: typeof fetch = async (url) => {
        if (String(url).endsWith('/input_tokens'))
          return Response.json({ object: 'response.input_tokens', input_tokens: tokens });
        generated++;
        return modelResponse(assessment());
      };
      if (tokens === 524288) {
        await expect(run(transport)).resolves.toMatchObject({ verdict: 'approve' });
        expect(generated).toBe(3);
      } else {
        await expect(run(transport)).rejects.toMatchObject({
          code: 'review_model_token_limit',
          outcome: { verdict: 'hold', assessments: [] },
        });
        expect(generated).toBe(0);
      }
    },
  );

  it.each([
    null,
    {},
    { object: 'response.input_tokens', input_tokens: 0 },
    { object: 'response.input_tokens', input_tokens: -1 },
    { object: 'response.input_tokens', input_tokens: 1.5 },
    { object: 'wrong', input_tokens: 1000 },
    { object: 'response.input_tokens', input_tokens: 1000, extra: true },
  ])('holds without generation for malformed count %j', async (count) => {
    const transport = vi.fn(async () => Response.json(count)) as unknown as typeof fetch;
    await expect(run(transport)).rejects.toMatchObject({ code: 'invalid_model_token_count' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([401, 429, 503])(
    'holds on count HTTP %i without generation or provider detail',
    async (status) => {
      const transport = vi.fn(
        async () => new Response('private upstream detail', { status }),
      ) as unknown as typeof fetch;
      await expect(run(transport)).rejects.toMatchObject({
        code: `review_model_token_count_http_${status}`,
        message: `review_model_token_count_http_${status}`,
      });
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it('holds on count transport failure and malformed JSON before generation', async () => {
    await expect(
      run(async () => {
        throw new Error('sensitive provider detail');
      }),
    ).rejects.toMatchObject({ code: 'review_model_token_count_unavailable' });
    await expect(run(async () => new Response('{bad'))).rejects.toMatchObject({
      code: 'invalid_model_token_count',
    });
  });

  it('bounds count responses independently and cancels oversized streams', async () => {
    const cancel = vi.fn();
    const transport = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4097));
            },
            cancel,
          }),
        ),
    ) as unknown as typeof fetch;
    await expect(run(transport)).rejects.toMatchObject({ code: 'review_model_response_limit' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledOnce();
  });

  it.each(['gpt-6-astra', '__proto__', 'constructor'])(
    'rejects unsupported model %s before any network call',
    async (model) => {
      const transport = vi.fn() as unknown as typeof fetch;
      await expect(run(transport, { model })).rejects.toMatchObject({
        code: 'unsupported_review_model',
      });
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it('keeps the global complete-input byte bound and fails before token billing', async () => {
    const oversized = {
      ...snapshot,
      content: [
        {
          path: 'large.txt',
          side: 'head' as const,
          blobSha: headSha,
          sha256: 'f'.repeat(64),
          text: 'x'.repeat(2 * 1024 * 1024),
        },
      ],
    };
    const transport = vi.fn() as unknown as typeof fetch;
    await expect(run(transport, { snapshot: oversized })).rejects.toMatchObject({
      code: 'review_model_input_limit',
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it('retains prior qualified evidence when the overall deadline cancels a later count body', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let counts = 0;
    let generations = 0;
    const transport: typeof fetch = async (url) => {
      if (!String(url).endsWith('/input_tokens')) {
        generations++;
        return modelResponse(assessment());
      }
      if (++counts === 1)
        return Response.json({ object: 'response.input_tokens', input_tokens: 1000 });
      return new Response(
        new ReadableStream({
          start() {
            queueMicrotask(() => controller.abort());
          },
          cancel,
        }),
      );
    };
    await expect(run(transport, { signal: controller.signal })).rejects.toMatchObject({
      code: 'review_model_execution_timeout',
      outcome: {
        verdict: 'hold',
        reason: 'review_model_execution_timeout',
        assessments: [{ assessment: { verdict: 'approve' } }],
      },
    });
    expect(generations).toBe(1);
    // Cancellation must not require another provider chunk to complete the HOLD.
    expect(counts).toBe(2);
  });

  it('cancels a blocked response body while retaining validated prior assessments', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let generations = 0;
    const transport: typeof fetch = async (url) => {
      if (String(url).endsWith('/input_tokens'))
        return Response.json({ object: 'response.input_tokens', input_tokens: 1000 });
      if (++generations === 1) return modelResponse(assessment());
      return new Response(
        new ReadableStream({
          start() {
            setTimeout(() => controller.abort(), 0);
          },
          cancel,
        }),
      );
    };
    await expect(run(transport, { signal: controller.signal })).rejects.toMatchObject({
      code: 'review_model_execution_timeout',
      outcome: { assessments: [{ assessment: { verdict: 'approve' } }] },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(generations).toBe(2);
  });
});

describe('preflight uncertainty retention', () => {
  it('keeps actionable private needs when the next exact count is unavailable', async () => {
    let counts = 0;
    let generations = 0;
    const transport: typeof fetch = async (url) => {
      if (String(url).endsWith('/input_tokens')) {
        if (++counts === 2) throw new Error('private transport detail');
        return Response.json({ object: 'response.input_tokens', input_tokens: 1000 });
      }
      generations++;
      return modelResponse(
        assessment({
          verdict: 'uncertain',
          confidence: 0.4,
          needs: ['Verify the authorization caller supplied in changed-2.ts.'],
        }),
      );
    };
    const error = await requestStructuredReview({
      snapshot,
      apiKey: 'sk-synthetic-test-key-not-live',
      projectId: 'proj_synthetic123456',
      model: 'gpt-6.1-sol',
      policyVersion: 'review-policy-1',
      fetchImpl: transport,
    }).catch((error) => error);
    expect(error).toBeInstanceOf(StructuredReviewHoldError);
    expect(error.outcome).toMatchObject({
      verdict: 'hold',
      reason: 'review_model_token_count_unavailable',
      assessments: [
        {
          assessment: {
            verdict: 'uncertain',
            needs: ['Verify the authorization caller supplied in changed-2.ts.'],
          },
        },
      ],
    });
    expect(error.outcome.assessments).toHaveLength(1);
    expect(generations).toBe(1);
    expect(JSON.stringify(error.outcome)).not.toContain('private transport detail');
  });
});
