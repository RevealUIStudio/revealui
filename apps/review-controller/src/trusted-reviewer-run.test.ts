import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { GitHubAppError } from './github-app.js';
import { REVIEW_SIZE_LIMIT_CODES } from './review-limits.js';
import {
  isAppBotLogin,
  isPolicyVersionLabel,
  isScheduledReviewSweep,
  readReviewerModelConfig,
  reviewSweepExitCode,
  runTrustedReviewSweep,
  SWEEP_MAX_MODEL_REVIEWS,
  SWEEP_MAX_PULL_REQUEST_AGE_DAYS,
  selectSweepPullRequests,
} from './trusted-reviewer-run.js';

describe('trusted reviewer sweep', () => {
  it('exits 1 for a size-limit code on the single pull request path', async () => {
    const lines: string[] = [];
    const failures = await runTrustedReviewSweep({
      pullRequests: [4],
      scheduled: false,
      reviewPullRequest: async () => {
        throw new GitHubAppError('review_file_too_large_for_model');
      },
      write: (line) => {
        lines.push(line);
      },
    });
    expect(failures).toBe(1);
    expect(reviewSweepExitCode(failures)).toBe(1);
    expect(isScheduledReviewSweep({ REVIEW_PULL_REQUEST_NUMBER: '4' })).toBe(false);
    expect(lines.join('')).not.toContain('APPROVE');
    expect(lines.join('')).not.toContain('CHANGES_REQUESTED');
  });

  it('does not exit 1 when a scheduled sweep sees only size-limit codes', async () => {
    const lines: string[] = [];
    const failures = await runTrustedReviewSweep({
      pullRequests: [4, 5],
      scheduled: true,
      reviewPullRequest: async (number) => {
        throw new GitHubAppError(
          number === 4 ? 'review_chunks_not_integrable' : 'review_diff_too_large_for_chunking',
        );
      },
      write: (line) => {
        lines.push(line);
      },
    });
    expect(failures).toBe(0);
    expect(reviewSweepExitCode(failures)).toBe(0);
    expect(isScheduledReviewSweep({})).toBe(true);
    expect(isScheduledReviewSweep({ REVIEW_PULL_REQUEST_NUMBER: '   ' })).toBe(true);
    const log = lines.join('');
    expect(log).toContain('too large for automated review');
    expect(log).toContain('needs a human');
    expect(log).not.toContain('APPROVE');
    expect(log).not.toContain('CHANGES_REQUESTED');
    for (const code of [
      'review_blob_limit',
      'review_file_limit',
      'review_content_limit',
      'review_integration_overflow',
    ]) {
      expect(REVIEW_SIZE_LIMIT_CODES).toContain(code);
    }
  });

  it('logs integration overflow on a sweep and exits 1 for one pull request', async () => {
    const sweep: string[] = [];
    const scheduled = await runTrustedReviewSweep({
      pullRequests: [9],
      scheduled: true,
      reviewPullRequest: async () => {
        throw new GitHubAppError('review_integration_overflow');
      },
      write: (line) => {
        sweep.push(line);
      },
    });
    expect(scheduled).toBe(0);
    expect(reviewSweepExitCode(scheduled)).toBe(0);
    expect(sweep.join('')).toContain('too large for automated review');
    const single = await runTrustedReviewSweep({
      pullRequests: [9],
      scheduled: false,
      reviewPullRequest: async () => {
        throw new GitHubAppError('review_integration_overflow');
      },
      write: () => undefined,
    });
    expect(single).toBe(1);
    expect(reviewSweepExitCode(single)).toBe(1);
  });

  it('still exits 1 when a scheduled sweep sees any other error', async () => {
    const lines: string[] = [];
    const failures = await runTrustedReviewSweep({
      pullRequests: [4, 6],
      scheduled: true,
      reviewPullRequest: async (number) => {
        if (number === 4) throw new GitHubAppError('review_blob_limit');
        throw new GitHubAppError('invalid_model_review');
      },
      write: (line) => {
        lines.push(line);
      },
    });
    expect(failures).toBe(1);
    expect(reviewSweepExitCode(failures)).toBe(1);
    expect(lines.join('')).toContain('invalid_model_review');
    const other = await runTrustedReviewSweep({
      pullRequests: [8],
      scheduled: true,
      reviewPullRequest: async () => {
        throw new Error('reviewer_error');
      },
      write: () => undefined,
    });
    expect(other).toBe(1);
    expect(reviewSweepExitCode(other)).toBe(1);
  });
  it('stops the sweep on the first model provider refusal and still exits 1', async () => {
    for (const code of ['review_model_quota_exhausted', 'review_model_rate_limited']) {
      const lines: string[] = [];
      const seen: number[] = [];
      const failures = await runTrustedReviewSweep({
        pullRequests: [10, 11, 12, 13],
        scheduled: true,
        reviewPullRequest: async (number) => {
          seen.push(number);
          if (number === 10) throw new GitHubAppError('review_file_too_large_for_model');
          if (number === 11) throw new GitHubAppError(code);
        },
        write: (line) => {
          lines.push(line);
        },
      });
      expect(seen).toEqual([10, 11]);
      expect(failures).toBe(1);
      expect(reviewSweepExitCode(failures)).toBe(1);
      const log = lines.join('');
      expect(log).toContain(`PR #11 failed: ${code}`);
      expect(log).toContain('2 pull requests deferred to the next run');
    }
  });

  it('keeps sweeping after an ordinary model HTTP error', async () => {
    const seen: number[] = [];
    const failures = await runTrustedReviewSweep({
      pullRequests: [20, 21],
      scheduled: true,
      reviewPullRequest: async (number) => {
        seen.push(number);
        if (number === 20) throw new GitHubAppError('review_model_http_500');
      },
      write: () => undefined,
    });
    expect(seen).toEqual([20, 21]);
    expect(failures).toBe(1);
  });
});

describe('reviewer model configuration', () => {
  const base = { REVIEW_MODEL: 'anthropic/claude-sonnet-5.5', REVIEW_POLICY_VERSION: 'policy-2' };

  it('selects OpenRouter with its own key and binds the provider into the model id', () => {
    expect(
      readReviewerModelConfig({
        ...base,
        REVIEW_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: 'or-key',
        OPENAI_API_KEY: 'unused',
      }),
    ).toEqual({
      provider: 'openrouter',
      apiKey: 'or-key',
      model: 'anthropic/claude-sonnet-5.5',
      boundModel: 'openrouter.anthropic.claude-sonnet-5.5',
      policyVersion: 'policy-2',
    });
  });

  it('keeps the OpenAI path and its bare model binding', () => {
    expect(
      readReviewerModelConfig({
        REVIEW_PROVIDER: 'openai',
        OPENAI_API_KEY: 'oa-key',
        REVIEW_MODEL: 'gpt-6.1-sol',
        REVIEW_POLICY_VERSION: 'policy-2',
      }),
    ).toMatchObject({ provider: 'openai', apiKey: 'oa-key', boundModel: 'gpt-6.1-sol' });
  });

  it('fails closed on a missing or unknown provider, a missing key, or a bad model', () => {
    expect(() => readReviewerModelConfig({ ...base, OPENROUTER_API_KEY: 'k' })).toThrow(
      'REVIEW_PROVIDER is required',
    );
    expect(() =>
      readReviewerModelConfig({ ...base, REVIEW_PROVIDER: 'custom', OPENROUTER_API_KEY: 'k' }),
    ).toThrow('REVIEW_PROVIDER must be one of: openai, openrouter');
    expect(() =>
      readReviewerModelConfig({ ...base, REVIEW_PROVIDER: 'openrouter', OPENAI_API_KEY: 'k' }),
    ).toThrow('OPENROUTER_API_KEY is required');
    expect(() =>
      readReviewerModelConfig({ ...base, REVIEW_PROVIDER: 'openai', OPENAI_API_KEY: 'k' }),
    ).toThrow('REVIEW_MODEL is not a valid openai model name');
    expect(() =>
      readReviewerModelConfig({
        ...base,
        REVIEW_MODEL: 'openrouter/auto',
        REVIEW_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: 'k',
      }),
    ).toThrow('REVIEW_MODEL must be the pinned openrouter model anthropic/claude-sonnet-5.5');
    expect(() =>
      readReviewerModelConfig({
        ...base,
        REVIEW_POLICY_VERSION: 'bad policy',
        REVIEW_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: 'k',
      }),
    ).toThrow('invalid REVIEW_POLICY_VERSION');
  });
});

describe('reviewer provider selection and key gating', () => {
  const pinned = { REVIEW_MODEL: 'anthropic/claude-sonnet-5.5', REVIEW_POLICY_VERSION: 'policy-2' };

  it('fails closed on a missing, empty, or blank provider', () => {
    for (const value of [undefined, '', '   ', '\n']) {
      expect(() =>
        readReviewerModelConfig({
          ...pinned,
          REVIEW_PROVIDER: value,
          OPENROUTER_API_KEY: 'or-key',
          OPENAI_API_KEY: 'oa-key',
        }),
      ).toThrow('REVIEW_PROVIDER is required');
    }
  });

  it('uses only the key that matches the provider', () => {
    expect(
      readReviewerModelConfig({
        ...pinned,
        REVIEW_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: 'or-key',
        OPENAI_API_KEY: 'oa-key',
      }).apiKey,
    ).toBe('or-key');
    expect(
      readReviewerModelConfig({
        REVIEW_PROVIDER: 'openai',
        REVIEW_MODEL: 'gpt-6.1-sol',
        REVIEW_POLICY_VERSION: 'policy-2',
        OPENROUTER_API_KEY: 'or-key',
        OPENAI_API_KEY: 'oa-key',
      }).apiKey,
    ).toBe('oa-key');
    expect(() =>
      readReviewerModelConfig({
        ...pinned,
        REVIEW_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: ' ',
        OPENAI_API_KEY: 'oa-key',
      }),
    ).toThrow('OPENROUTER_API_KEY is required');
    expect(() =>
      readReviewerModelConfig({
        REVIEW_PROVIDER: 'openai',
        REVIEW_MODEL: 'gpt-6.1-sol',
        REVIEW_POLICY_VERSION: 'policy-2',
        OPENROUTER_API_KEY: 'or-key',
      }),
    ).toThrow('OPENAI_API_KEY is required');
  });

  it('rejects any OpenRouter model variable other than the pinned model', () => {
    for (const model of [
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5-20261201',
      'anthropic/claude-sonnet-5.5:free',
      'openrouter/auto',
    ]) {
      expect(() =>
        readReviewerModelConfig({
          ...pinned,
          REVIEW_MODEL: model,
          REVIEW_PROVIDER: 'openrouter',
          OPENROUTER_API_KEY: 'or-key',
        }),
      ).toThrow('REVIEW_MODEL must be the pinned openrouter model anthropic/claude-sonnet-5.5');
    }
  });

  it('passes each provider key to the workflow step only for its own provider', () => {
    const workflow = readFileSync(
      fileURLToPath(new URL('../../../.github/workflows/trusted-reviewer.yml', import.meta.url)),
      'utf8',
    );
    const env = (name: string) =>
      workflow
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith(`${name}:`));
    // Build the GitHub expression text without a template placeholder literal.
    const expr = (body: string) => ['$', '{{ ', body, ' }}'].join('');
    expect(env('REVIEW_PROVIDER')).toEqual([
      `REVIEW_PROVIDER: ${expr('vars.REVEALFLEET_REVIEW_PROVIDER')}`,
    ]);
    expect(env('OPENAI_API_KEY')).toEqual([
      `OPENAI_API_KEY: ${expr("vars.REVEALFLEET_REVIEW_PROVIDER == 'openai' && secrets.REVEALFLEET_REVIEWER_OPENAI_API_KEY || ''")}`,
    ]);
    expect(env('OPENROUTER_API_KEY')).toEqual([
      `OPENROUTER_API_KEY: ${expr("vars.REVEALFLEET_REVIEW_PROVIDER == 'openrouter' && secrets.REVEALFLEET_REVIEWER_OPENROUTER_API_KEY || ''")}`,
    ]);
    expect(workflow.split('secrets.REVEALFLEET_REVIEWER_OPENAI_API_KEY')).toHaveLength(2);
    expect(workflow.split('secrets.REVEALFLEET_REVIEWER_OPENROUTER_API_KEY')).toHaveLength(2);
  });
});

describe('trusted reviewer sweep bounds', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const pr = (number: number, ageMs: number, draft = false) => ({
    number,
    draft,
    updatedAtMs: now - ageMs,
    headSha: 'a'.repeat(40),
  });

  it('uses a small named cap and idle window', () => {
    expect(SWEEP_MAX_MODEL_REVIEWS).toBe(3);
    expect(SWEEP_MAX_PULL_REQUEST_AGE_DAYS).toBe(3);
  });

  it('skips drafts and idle pull requests and orders the rest by recent activity', () => {
    const selection = selectSweepPullRequests(
      [
        pr(1, 4 * day),
        pr(2, 2 * day),
        pr(3, day, true),
        pr(4, 3 * day),
        pr(5, 60_000),
        pr(6, 3 * day + 1),
      ],
      now,
    );
    expect(selection).toEqual({ numbers: [5, 2, 4], skippedDraft: 1, skippedIdle: 2 });
  });

  it('treats an unreadable activity time as idle', () => {
    const selection = selectSweepPullRequests(
      [{ number: 9, draft: false, updatedAtMs: Number.NaN, headSha: 'a'.repeat(40) }],
      now,
    );
    expect(selection.numbers).toEqual([]);
    expect(selection.skippedIdle).toBe(1);
  });

  it('stops claiming model calls at the cap and defers the rest without failing', async () => {
    const lines: string[] = [];
    const reviewed: number[] = [];
    const failures = await runTrustedReviewSweep({
      pullRequests: [1, 2, 3, 4, 5],
      scheduled: true,
      write: (line) => {
        lines.push(line);
      },
      reviewPullRequest: async (number, gate) => {
        if (!gate.claimModelCall()) return 'deferred';
        reviewed.push(number);
        return 'reviewed';
      },
    });
    expect(reviewed).toEqual([1, 2, 3]);
    expect(failures).toBe(0);
    expect(lines.join('')).toContain('cap of 3 reached; 2 pull requests deferred');
  });

  it('does not spend the cap on pull requests that need no model call', async () => {
    const reviewed: number[] = [];
    await runTrustedReviewSweep({
      pullRequests: [1, 2, 3, 4, 5, 6],
      scheduled: true,
      maxModelReviews: 2,
      write: () => undefined,
      reviewPullRequest: async (number, gate) => {
        if (number % 2 === 1) return 'skipped';
        if (!gate.claimModelCall()) return 'deferred';
        reviewed.push(number);
        return 'reviewed';
      },
    });
    expect(reviewed).toEqual([2, 4]);
  });

  it('counts a failed model review against the cap', async () => {
    const claimed = vi.fn();
    const failures = await runTrustedReviewSweep({
      pullRequests: [1, 2, 3, 4],
      scheduled: true,
      maxModelReviews: 2,
      write: () => undefined,
      reviewPullRequest: async (_number, gate) => {
        if (!gate.claimModelCall()) return 'deferred';
        claimed();
        throw new GitHubAppError('invalid_model_review');
      },
    });
    expect(claimed).toHaveBeenCalledTimes(2);
    expect(failures).toBe(2);
  });

  it('never caps a targeted single pull request run', async () => {
    let granted = false;
    await runTrustedReviewSweep({
      pullRequests: [8],
      scheduled: false,
      maxModelReviews: 0,
      write: () => undefined,
      reviewPullRequest: async (_number, gate) => {
        granted = gate.claimModelCall();
      },
    });
    expect(granted).toBe(true);
  });

  it('wires the sweep to the bounded selection and the sweep-only handler options', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./trusted-reviewer-run.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain("listOpenPullRequests('test')");
    expect(source).toContain('sweep: scheduled');
    expect(source).toContain('claimModelCall: gate.claimModelCall');
  });
});

describe('hosted reviewer env checks without regex', () => {
  it('accepts policy version labels of the allowed characters only', () => {
    for (const value of ['policy-2', 'a', 'v1.2_x:y', 'x'.repeat(128)])
      expect(isPolicyVersionLabel(value)).toBe(true);
    for (const value of ['', 'x'.repeat(129), 'has space', 'a/b', 'caf\u00e9', 'x\n'])
      expect(isPolicyVersionLabel(value)).toBe(false);
  });

  it('accepts GitHub App bot logins only', () => {
    for (const value of ['revealui-reviewer[bot]', 'a[bot]', 'A1-b2[bot]'])
      expect(isAppBotLogin(value)).toBe(true);
    for (const value of [
      '[bot]',
      'reviewer',
      'reviewer[bot] ',
      'a_b[bot]',
      'a.b[bot]',
      'x[bot][bot]',
    ])
      expect(isAppBotLogin(value)).toBe(false);
  });
});
