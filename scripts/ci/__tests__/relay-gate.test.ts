import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { closeConclusion, conclusionFor, parseArgs } from '../publish-check.mjs';
import { resolveRelayPullRequest, selectPullRequest } from '../resolve-relay-pr.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');
const require = createRequire(import.meta.url);

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const HEAD_REPO = 'RevealUIStudio/revealui';
const FORK_REPO = 'someone/revealui';
const pr = (number: number, head: string, base = 'test', state = 'open', repo = HEAD_REPO) => ({
  number,
  state,
  head: { sha: head, repo: { full_name: repo } },
  base: { ref: base },
});

describe('relay pull request resolution', () => {
  it('accepts exactly one open pull request on the relay head', () => {
    expect(
      selectPullRequest([pr(7, HEAD)], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases: ['test', 'main'],
      }),
    ).toEqual({
      ok: true,
      number: 7,
      base: 'test',
      head: HEAD,
    });
  });

  it('refuses a moved head, a closed pull request, or an unknown base', () => {
    const allowedBases = ['test', 'main'];
    expect(
      selectPullRequest([pr(7, OTHER)], { headSha: HEAD, headRepo: HEAD_REPO, allowedBases }).ok,
    ).toBe(false);
    expect(
      selectPullRequest([pr(7, HEAD, 'test', 'closed')], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases,
      }).ok,
    ).toBe(false);
    expect(
      selectPullRequest([pr(7, HEAD, 'feature')], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases,
      }).ok,
    ).toBe(false);
    expect(selectPullRequest([], { headSha: HEAD, headRepo: HEAD_REPO, allowedBases }).ok).toBe(
      false,
    );
  });

  it('refuses ambiguity and a short sha', () => {
    const allowedBases = ['test', 'main'];
    expect(
      selectPullRequest([pr(7, HEAD), pr(8, HEAD, 'main')], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases,
      }).ok,
    ).toBe(false);
    expect(
      selectPullRequest([pr(7, HEAD)], { headSha: 'abc1234', headRepo: HEAD_REPO, allowedBases })
        .ok,
    ).toBe(false);
  });

  it('dedupes the same pull request listed twice', () => {
    expect(
      selectPullRequest([pr(7, HEAD), pr(7, HEAD)], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases: ['test'],
      }).ok,
    ).toBe(true);
  });
});

describe('relay resolver head binding', () => {
  const allowedBases = ['test', 'main'];

  it('refuses a head shared by two open pull requests, even across repositories', () => {
    expect(
      selectPullRequest([pr(7, HEAD), pr(8, HEAD, 'test', 'open', FORK_REPO)], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases,
      }),
    ).toEqual({ ok: false, reason: 'more than one open pull request matches the relay head' });
  });

  it('refuses a pull request whose head repository is not the relay head repository', () => {
    expect(
      selectPullRequest([pr(7, HEAD, 'test', 'open', FORK_REPO)], {
        headSha: HEAD,
        headRepo: HEAD_REPO,
        allowedBases,
      }),
    ).toEqual({
      ok: false,
      reason: 'pull request head repository does not match the relay head repository',
    });
    const noRepo = {
      number: 7,
      state: 'open',
      head: { sha: HEAD, repo: null },
      base: { ref: 'test' },
    };
    expect(
      selectPullRequest([noRepo], { headSha: HEAD, headRepo: HEAD_REPO, allowedBases }).ok,
    ).toBe(false);
  });

  it('refuses a missing or malformed relay head repository', () => {
    expect(selectPullRequest([pr(7, HEAD)], { headSha: HEAD, headRepo: '', allowedBases }).ok).toBe(
      false,
    );
    expect(
      selectPullRequest([pr(7, HEAD)], { headSha: HEAD, headRepo: 'not a repo', allowedBases }).ok,
    ).toBe(false);
  });

  const env = {
    GH_TOKEN: 'token',
    GITHUB_REPOSITORY: HEAD_REPO,
    HEAD_SHA: HEAD,
    HEAD_REPO,
    HEAD_OWNER: 'RevealUIStudio',
    HEAD_BRANCH: 'ci/example',
    RELAY_PR_NUMBERS: '7',
    ALLOWED_BASES: 'test main',
  };

  it('also reads commits/{sha}/pulls and refuses a second open pull request found only there', async () => {
    const urls: string[] = [];
    const fetchJson = async (url: string) => {
      urls.push(url);
      if (url.endsWith('/pulls/7')) return pr(7, HEAD);
      if (url.includes(`/commits/${HEAD}/pulls`)) {
        return [pr(7, HEAD), pr(9, HEAD, 'main', 'open', FORK_REPO)];
      }
      throw new Error(`unexpected ${url}`);
    };
    await expect(resolveRelayPullRequest(env, fetchJson)).rejects.toThrow(
      'more than one open pull request matches the relay head',
    );
    expect(urls.some((url) => url.includes(`/commits/${HEAD}/pulls`))).toBe(true);
  });

  it('resolves when the association list agrees with the relay pull request', async () => {
    const fetchJson = async (url: string) => {
      if (url.endsWith('/pulls/7')) return pr(7, HEAD);
      if (url.includes(`/commits/${HEAD}/pulls`))
        return [pr(7, HEAD), pr(5, HEAD, 'test', 'closed')];
      throw new Error(`unexpected ${url}`);
    };
    await expect(resolveRelayPullRequest(env, fetchJson)).resolves.toEqual({
      number: 7,
      base: 'test',
      head: HEAD,
    });
  });

  it('reads every page of commits/{sha}/pulls and refuses an open pull request found on a later page', async () => {
    const closed = Array.from({ length: 100 }, (_, index) =>
      pr(1000 + index, HEAD, 'test', 'closed'),
    );
    const pages: number[] = [];
    const fetchJson = async (url: string) => {
      if (url.endsWith('/pulls/7')) return pr(7, HEAD);
      if (url.includes(`/commits/${HEAD}/pulls`)) {
        const page = Number(new URL(url).searchParams.get('page') ?? '1');
        pages.push(page);
        if (page === 1) return [pr(7, HEAD), ...closed.slice(1)];
        return [pr(9, HEAD, 'main', 'open', FORK_REPO)];
      }
      throw new Error(`unexpected ${url}`);
    };
    await expect(resolveRelayPullRequest(env, fetchJson)).rejects.toThrow(
      'more than one open pull request matches the relay head',
    );
    expect(pages).toEqual([1, 2]);
  });

  it('refuses when the association list is still full after the page limit', async () => {
    const full = Array.from({ length: 100 }, (_, index) =>
      pr(2000 + index, HEAD, 'test', 'closed'),
    );
    const fetchJson = async (url: string) => {
      if (url.endsWith('/pulls/7')) return pr(7, HEAD);
      if (url.includes(`/commits/${HEAD}/pulls`)) return full;
      throw new Error(`unexpected ${url}`);
    };
    await expect(resolveRelayPullRequest(env, fetchJson)).rejects.toThrow(
      'too long to prove unique',
    );
  });

  it('fails closed when HEAD_REPO is missing or the association lookup fails', async () => {
    const ok = async (url: string) => (url.endsWith('/pulls/7') ? pr(7, HEAD) : [pr(7, HEAD)]);
    await expect(resolveRelayPullRequest({ ...env, HEAD_REPO: '' }, ok)).rejects.toThrow(
      'HEAD_REPO',
    );
    const down = async (url: string) => {
      if (url.endsWith('/pulls/7')) return pr(7, HEAD);
      throw new Error('github api returned 502');
    };
    await expect(resolveRelayPullRequest(env, down)).rejects.toThrow('502');
  });
});

describe('gate check close after an early open', () => {
  it('closes as failure on a resolve error whatever the gate outcome', () => {
    for (const resolveOutcome of ['failure', 'cancelled', 'skipped', '']) {
      expect(
        closeConclusion({ outcome: 'success', resolveOutcome, base: 'test', skipBases: 'main' }),
      ).toBe('failure');
      expect(closeConclusion({ outcome: '', resolveOutcome, base: '', skipBases: 'main' })).toBe(
        'failure',
      );
    }
  });

  it('closes as skipped only for a resolved skip base', () => {
    expect(
      closeConclusion({ outcome: '', resolveOutcome: 'success', base: 'main', skipBases: 'main' }),
    ).toBe('skipped');
    expect(
      closeConclusion({ outcome: '', resolveOutcome: 'success', base: 'test', skipBases: 'main' }),
    ).toBe('failure');
    expect(
      closeConclusion({
        outcome: 'success',
        resolveOutcome: 'success',
        base: 'test',
        skipBases: 'main',
      }),
    ).toBe('success');
    expect(closeConclusion({ outcome: 'success', resolveOutcome: 'success', base: 'main' })).toBe(
      'success',
    );
  });

  it('keeps the strict outcome rule without a resolve outcome', () => {
    expect(closeConclusion({ outcome: 'success' })).toBe('success');
    expect(closeConclusion({ outcome: 'skipped', base: 'main', skipBases: 'main' })).toBe(
      'failure',
    );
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
  ])('%s runs from the default branch only and publishes on the exact head', (_file, text, name) => {
    expect(text).toContain('workflow_run:');
    expect(text).toContain('workflows: [PR Event Relay]');
    expect(text).toContain("if: github.event.workflow_run.event == 'pull_request'");
    expect(text.includes('pull_request_target')).toBe(false);
    expect(text.includes('download-artifact')).toBe(false);
    expect(text.includes('pull_request.head')).toBe(false);
    expect(text.includes(['ref: $', '{{ github.event.workflow_run.head'].join(''))).toBe(false);
    expect(text).toContain(['ref: $', '{{ github.workflow_sha }}'].join(''));
    expect(text).toContain('persist-credentials: false');
    // The leak scan publisher posts its check run with the gate publisher App
    // token, so GITHUB_TOKEN stays read-only there. The other gates post with
    // GITHUB_TOKEN and hold checks: write.
    if (name === 'Client / prospect name leak scan') {
      expect(text.includes('statuses: write')).toBe(false);
      expect(text).toContain('permission-checks: write');
      expect(text).toContain('steps.app-token.outputs.token');
    } else {
      expect(text).toContain('checks: write');
    }
    expect(text.includes('pull-requests: write')).toBe(false);
    expect(text.includes('contents: write')).toBe(false);
    expect(text).toContain(`publish-check.mjs open --name "${name}"`);
    expect(text).toContain(`publish-check.mjs close --name "${name}"`);
    expect(text).toContain('node scripts/ci/resolve-relay-pr.mjs');
    // The publisher job itself must not carry the required context name.
    expect(text.includes(`\n    name: ${name}\n`)).toBe(false);
  });

  it('binds the review gate to the relay head and always closes its check', () => {
    expect(review).toContain('--expect-head "$HEAD_SHA"');
    const close = review.slice(review.indexOf('- name: Close check run'));
    expect(close).toContain('if: always()');
    expect(review.indexOf('publish-check.mjs open')).toBeLessThan(
      review.indexOf('node scripts/ci/resolve-relay-pr.mjs'),
    );
  });
});

describe('trusted gate judge never leaves an older success standing', () => {
  const judge = read('.github/workflows/trusted-gate-judge.yml');
  const step = (name: string): string => {
    const start = judge.indexOf(`- name: ${name}`);
    const next = judge.indexOf('\n      - ', start + 1);
    return judge.slice(start, next === -1 ? undefined : next);
  };

  it('opens the check before resolving and closes it whenever the open succeeded', () => {
    expect(judge.indexOf('publish-check.mjs open')).toBeLessThan(
      judge.indexOf('node scripts/ci/resolve-relay-pr.mjs'),
    );
    expect(step('Open check run on the exact head').includes('if:')).toBe(false);
    const close = step('Close check run');
    expect(close).toContain("if: always() && steps.open.conclusion == 'success'");
    expect(close).toContain(['RESOLVE_OUTCOME: $', '{{ steps.pr.outcome }}'].join(''));
    expect(close).toContain('--resolve-outcome "$RESOLVE_OUTCOME"');
    expect(close).toContain('--skip-bases main');
  });

  it.each([
    ['security-review-gate.yml', read('.github/workflows/security-review-gate.yml')],
    ['trusted-gate-judge.yml', judge],
  ])('%s binds the resolver to the relay head repository', (_file, text) => {
    expect(text).toContain(
      ['HEAD_REPO: $', '{{ github.event.workflow_run.head_repository.full_name }}'].join(''),
    );
  });
});

describe('relay event types', () => {
  it('relays exactly the reviewed pull request actions, including edited for retargets', () => {
    const relay = read('.github/workflows/pr-event-relay.yml');
    const match = relay.match(/\n {4}types: \[([^\]]*)\]/);
    expect(match).not.toBeNull();
    const types = (match?.[1] ?? '').split(',').map((value) => value.trim());
    expect(types).toEqual([
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
      'edited',
      'labeled',
      'unlabeled',
    ]);
    expect(relay).toMatch(/# Keep edited: retargeting a pull request/);
  });

  it('refreshes the security review gate and backflow check when a pull request becomes ready', () => {
    const load = (file: string) =>
      parse(read(`.github/workflows/${file}`)) as {
        on: Record<string, { types?: string[]; workflows?: string[] }>;
      };
    const ready: Record<string, boolean> = {};
    const skipped = [
      'ci.yml',
      'docker.yml',
      'no-submodules.yml',
      'commit-signatures.yml',
      'copy-guard.yml',
      'deterministic-checks.yml',
      'drizzle-journal-when.yml',
      'review-controller-validation.yml',
    ];
    for (const file of ['pr-event-relay.yml', 'backflow-main-into-test.yml', ...skipped]) {
      const on = load(file).on;
      ready[file] = ['pull_request', 'pull_request_target'].some((event) =>
        on[event]?.types?.includes('ready_for_review'),
      );
    }
    expect(ready).toEqual({
      'pr-event-relay.yml': true,
      'backflow-main-into-test.yml': true,
      ...Object.fromEntries(skipped.map((file) => [file, false])),
    });
    // The ready transition re-evaluates receipts and reviews before a draft becomes mergeable.
    expect(load('security-review-gate.yml').on.workflow_run).toEqual({
      workflows: ['PR Event Relay'],
      types: ['completed'],
    });
    expect(load('trusted-reviewer.yml').on.workflow_run).toEqual({
      workflows: ['PR Event Relay'],
      types: ['completed'],
    });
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
