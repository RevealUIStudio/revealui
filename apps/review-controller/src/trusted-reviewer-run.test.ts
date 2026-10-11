import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GitHubAppClient } from './github-app.js';
import { REVIEW_MAX_PULL_REQUESTS, reviewPullRequestPlan } from './trusted-reviewer-run.js';

describe('protected reviewer job planning', () => {
  it('selects only ready PRs through the scoped maintained reader', async () => {
    const github = {
      getPullRequest: vi.fn(),
      listOpenPullRequestNumbers: vi.fn().mockResolvedValue([8, 2, 5]),
    };
    await expect(reviewPullRequestPlan(github)).resolves.toEqual([2, 5, 8]);
    expect(github.listOpenPullRequestNumbers).toHaveBeenCalledWith('test', { readyOnly: true });
    expect(github.getPullRequest).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'open', draft: true },
    { state: 'closed', draft: false },
  ])('does not schedule a draft or closed event PR: %j', async (pr) => {
    const github = {
      getPullRequest: vi.fn().mockResolvedValue(pr),
      listOpenPullRequestNumbers: vi.fn(),
    };
    await expect(reviewPullRequestPlan(github, 12)).resolves.toEqual([]);
    expect(github.listOpenPullRequestNumbers).not.toHaveBeenCalled();
  });

  it('keeps an event PR isolated from the scheduled batch', async () => {
    const github = {
      getPullRequest: vi.fn().mockResolvedValue({ state: 'open', draft: false }),
      listOpenPullRequestNumbers: vi.fn(),
    };
    await expect(reviewPullRequestPlan(github, 12)).resolves.toEqual([12]);
    expect(github.listOpenPullRequestNumbers).not.toHaveBeenCalled();
  });

  it.each([
    [1, 1],
    [0],
    [-1],
    [Number.MAX_SAFE_INTEGER + 1],
    Array.from({ length: REVIEW_MAX_PULL_REQUESTS + 1 }, (_, index) => index + 1),
  ])(
    'holds malformed or oversized batches without silently dropping work: %j',
    async (...numbers) => {
      const github = {
        getPullRequest: vi.fn(),
        listOpenPullRequestNumbers: vi.fn().mockResolvedValue(numbers),
      };
      await expect(reviewPullRequestPlan(github)).rejects.toThrow(
        'invalid_review_pull_request_plan',
      );
    },
  );

  it('fails closed on incomplete event metadata', async () => {
    const github = {
      getPullRequest: vi.fn().mockResolvedValue({ state: 'open' }),
      listOpenPullRequestNumbers: vi.fn(),
    };
    await expect(reviewPullRequestPlan(github, 12)).rejects.toThrow(
      'invalid_review_pull_request_plan',
    );
  });

  it('filters draft metadata in the real App reader before any file snapshot fetch', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pr = (number: number, draft: boolean) => ({
      number,
      draft,
      state: 'open',
      base: { ref: 'test', repo: { id: 300, full_name: 'RevealUIStudio/revealui' } },
      head: { repo: { id: 300, full_name: 'RevealUIStudio/revealui' } },
    });
    const requests: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/app/installations/200/access_tokens'))
        return Response.json(
          { token: `ghs_${'x'.repeat(36)}`, expires_at: '2026-10-09T14:00:00Z' },
          { status: 201 },
        );
      if (url.includes('/pulls?state=open&base=test'))
        return Response.json([pr(1, true), pr(2, false)]);
      throw new Error('unexpected request');
    });
    const github = new GitHubAppClient(
      {
        appId: 100,
        installationId: 200,
        repositoryId: 300,
        repositoryFullName: 'RevealUIStudio/revealui',
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        role: 'reviewer',
      },
      fetchImpl,
      () => Date.parse('2026-10-09T13:00:00Z'),
    );
    await expect(reviewPullRequestPlan(github)).resolves.toEqual([2]);
    expect(requests).toHaveLength(2);
  });
});
