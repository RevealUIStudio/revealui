import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { conclusionFor, parseArgs } from '../publish-check.mjs';
import { selectPullRequest } from '../resolve-relay-pr.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');
const require = createRequire(import.meta.url);

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const pr = (number: number, head: string, base = 'test', state = 'open') => ({
  number,
  state,
  head: { sha: head },
  base: { ref: base },
});

describe('relay pull request resolution', () => {
  it('accepts exactly one open pull request on the relay head', () => {
    expect(
      selectPullRequest([pr(7, HEAD)], { headSha: HEAD, allowedBases: ['test', 'main'] }),
    ).toEqual({
      ok: true,
      number: 7,
      base: 'test',
      head: HEAD,
    });
  });

  it('refuses a moved head, a closed pull request, or an unknown base', () => {
    const allowedBases = ['test', 'main'];
    expect(selectPullRequest([pr(7, OTHER)], { headSha: HEAD, allowedBases }).ok).toBe(false);
    expect(
      selectPullRequest([pr(7, HEAD, 'test', 'closed')], { headSha: HEAD, allowedBases }).ok,
    ).toBe(false);
    expect(selectPullRequest([pr(7, HEAD, 'feature')], { headSha: HEAD, allowedBases }).ok).toBe(
      false,
    );
    expect(selectPullRequest([], { headSha: HEAD, allowedBases }).ok).toBe(false);
  });

  it('refuses ambiguity and a short sha', () => {
    const allowedBases = ['test', 'main'];
    expect(
      selectPullRequest([pr(7, HEAD), pr(8, HEAD, 'main')], { headSha: HEAD, allowedBases }).ok,
    ).toBe(false);
    expect(selectPullRequest([pr(7, HEAD)], { headSha: 'abc1234', allowedBases }).ok).toBe(false);
  });

  it('dedupes the same pull request listed twice', () => {
    expect(
      selectPullRequest([pr(7, HEAD), pr(7, HEAD)], { headSha: HEAD, allowedBases: ['test'] }).ok,
    ).toBe(true);
  });
});

describe('gate check publisher', () => {
  it('is success only for an exact success outcome', () => {
    expect(conclusionFor('success')).toBe('success');
    for (const outcome of ['failure', 'skipped', 'cancelled', '', 'SUCCESS']) {
      expect(conclusionFor(outcome)).toBe('failure');
    }
  });

  it('only publishes the three gate names on a full sha', () => {
    expect(parseArgs(['open', '--name', 'Security review gate', '--sha', HEAD]).mode).toBe('open');
    expect(
      parseArgs(['open', '--name', 'Client / prospect name leak scan', '--sha', HEAD]).mode,
    ).toBe('open');
    expect(() => parseArgs(['open', '--name', 'Client / prospect', '--sha', HEAD])).toThrow();
    expect(() => parseArgs(['open', '--name', 'Quality', '--sha', HEAD])).toThrow();
    expect(() => parseArgs(['open', '--name', 'Security review gate', '--sha', 'abc'])).toThrow();
    expect(() =>
      parseArgs(['close', '--name', 'Trusted gate judge', '--sha', HEAD, '--id', '1;x']),
    ).toThrow();
    expect(
      parseArgs(['close', '--name', 'Trusted gate judge', '--sha', HEAD, '--id', '']).mode,
    ).toBe('close');
  });
});

describe('gate workflows never run pull request code with secrets', () => {
  const relay = read('.github/workflows/pr-event-relay.yml');
  const review = read('.github/workflows/security-review-gate.yml');
  const judge = read('.github/workflows/trusted-gate-judge.yml');
  const leaks = read('.github/workflows/check-client-leaks-publisher.yml');

  it('keeps the relay unprivileged', () => {
    expect(relay).toContain('permissions: {}');
    expect(relay).toContain('\n  pull_request:\n');
    expect(relay.includes('pull_request_target')).toBe(false);
    expect(relay.includes('secrets.')).toBe(false);
    expect(relay.includes('actions/checkout')).toBe(false);
    expect(relay.includes('upload-artifact')).toBe(false);
    expect(relay.includes('name: Security review gate')).toBe(false);
    expect(relay.includes('Trusted gate judge')).toBe(false);
    expect(relay.includes('Client / prospect name leak scan')).toBe(false);
  });

  it.each([
    ['security-review-gate.yml', review, 'Security review gate'],
    ['trusted-gate-judge.yml', judge, 'Trusted gate judge'],
    ['check-client-leaks-publisher.yml', leaks, 'Client / prospect name leak scan'],
  ])(
    '%s runs from the default branch only and publishes on the exact head',
    (_file, text, name) => {
      expect(text).toContain('workflow_run:');
      expect(text).toContain('workflows: [PR Event Relay]');
      expect(text).toContain("if: github.event.workflow_run.event == 'pull_request'");
      expect(text.includes('pull_request_target')).toBe(false);
      expect(text.includes('download-artifact')).toBe(false);
      expect(text.includes('pull_request.head')).toBe(false);
      expect(text.includes(['ref: $', '{{ github.event.workflow_run.head'].join(''))).toBe(false);
      expect(text).toContain(['ref: $', '{{ github.workflow_sha }}'].join(''));
      expect(text).toContain('persist-credentials: false');
      expect(text).toContain('checks: write');
      expect(text.includes('pull-requests: write')).toBe(false);
      expect(text.includes('contents: write')).toBe(false);
      expect(text).toContain(`publish-check.mjs open --name "${name}"`);
      expect(text).toContain(`publish-check.mjs close --name "${name}"`);
      expect(text).toContain('node scripts/ci/resolve-relay-pr.mjs');
      // The publisher job itself must not carry the required context name.
      expect(text.includes(`\n    name: ${name}\n`)).toBe(false);
    },
  );

  it('binds the review gate to the relay head and always closes its check', () => {
    expect(review).toContain('--expect-head "$HEAD_SHA"');
    const close = review.slice(review.indexOf('- name: Close check run'));
    expect(close).toContain('if: always()');
    expect(review.indexOf('publish-check.mjs open')).toBeLessThan(
      review.indexOf('node scripts/ci/resolve-relay-pr.mjs'),
    );
  });
});

describe('security review gate expected head', () => {
  const gate = require('../../validate/security-review-gate.cjs');

  it('holds unless the live head equals the expected head', () => {
    expect(gate.headStillMatches(1, 'o/r', HEAD, () => `${HEAD}\n`)).toBe(true);
    expect(gate.headStillMatches(1, 'o/r', HEAD, () => OTHER)).toBe(false);
    expect(
      gate.headStillMatches(1, 'o/r', HEAD, () => {
        throw new Error('api down');
      }),
    ).toBe(false);
  });

  it('accepts only a full sha for --expect-head', () => {
    expect(gate.parseExpectHead(['--pr', '1'])).toBe('');
    expect(gate.parseExpectHead(['--expect-head', HEAD])).toBe(HEAD);
  });
});

describe('trusted reviewer trigger', () => {
  const reviewer = read('.github/workflows/trusted-reviewer.yml');

  it('runs from the default branch through the relay, never a base-loaded PR trigger', () => {
    expect(reviewer).toContain('workflow_run:');
    expect(reviewer).toContain('workflows: [PR Event Relay]');
    expect(reviewer).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(reviewer).toContain(
      'github.event.workflow_run.head_repository.full_name == github.repository',
    );
    expect(reviewer.includes('pull_request_target')).toBe(false);
    expect(reviewer.includes('pull_request.head')).toBe(false);
    expect(reviewer.includes(['ref: $', '{{ github.event.workflow_run.head'].join(''))).toBe(false);
    expect(reviewer).toContain(['ref: $', '{{ github.workflow_sha }}'].join(''));
    expect(reviewer).toContain('persist-credentials: false');
    expect(reviewer).toContain('node scripts/ci/resolve-relay-pr.mjs');
    expect(reviewer).toContain(
      ['REVIEW_PULL_REQUEST_NUMBER: $', '{{ steps.pr.outputs.number }}'].join(''),
    );
  });

  it('reviews only pull requests into test and keeps the sweep', () => {
    expect(reviewer).toContain("steps.pr.outputs.base == 'test'");
    expect(reviewer).toContain("- cron: '17,47 * * * *'");
    expect(reviewer).toContain('cancel-in-progress: false');
  });
});
