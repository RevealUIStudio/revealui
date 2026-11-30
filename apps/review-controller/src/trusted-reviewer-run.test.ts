import { describe, expect, it } from 'vitest';
import { GitHubAppError } from './github-app.js';
import { REVIEW_SIZE_LIMIT_CODES } from './review-limits.js';
import {
  isScheduledReviewSweep,
  reviewSweepExitCode,
  runTrustedReviewSweep,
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
});
