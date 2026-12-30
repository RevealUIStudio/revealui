import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  ACTIONS_APP_ID,
  formatResult,
  isFullSha,
  provePromotion,
  requiredEvidence,
} from '../promotion-proof.mjs';
import { LABELS } from '../required-check-result.mjs';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../promotion-proof.mjs');

const REPO = 'RevealUIStudio/revealui';
const REPO_ID = 1127197866;
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  app: { id: number } | null;
}

interface Run {
  id: number;
  event: string;
  head_branch: string;
  head_sha: string;
  path: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  check_suite_id: number;
  head_repository: { id: number } | null;
  repository: { id: number };
}

interface World {
  runs: Record<string, Run[]>;
  suites: Record<number, CheckRun[]>;
  failRoute?: string;
  failStatus?: number;
  throwOn?: string;
  calls: string[];
}

const SUITE_BY_WORKFLOW: Record<string, number> = { 'ci.yml': 101, 'docker.yml': 202 };

function greenRun(workflow: string, overrides: Partial<Run> = {}): Run {
  return {
    id: workflow === 'ci.yml' ? 5000 : 6000,
    event: 'push',
    head_branch: 'test',
    head_sha: SHA,
    path: `.github/workflows/${workflow}`,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
    check_suite_id: SUITE_BY_WORKFLOW[workflow] ?? 0,
    head_repository: { id: REPO_ID },
    repository: { id: REPO_ID },
    ...overrides,
  };
}

function greenChecks(workflow: string): CheckRun[] {
  const requirement = requiredEvidence().find((entry) => entry.workflow === workflow);
  const names = requirement ? requirement.checks : [];
  return names.map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    head_sha: SHA,
    app: { id: ACTIONS_APP_ID },
  }));
}

function greenWorld(): World {
  return {
    runs: { 'ci.yml': [greenRun('ci.yml')], 'docker.yml': [greenRun('docker.yml')] },
    suites: { 101: greenChecks('ci.yml'), 202: greenChecks('docker.yml') },
    calls: [],
  };
}

function fakeFetch(world: World): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const route = url.pathname;
    world.calls.push(`${route}?${url.searchParams.toString()}`);
    if (world.throwOn && route.includes(world.throwOn)) throw new Error('network down');
    if (world.failRoute && route.includes(world.failRoute)) {
      return new Response('{"message":"boom"}', { status: world.failStatus ?? 500 });
    }
    const runsPrefix = `/repos/${REPO}/actions/workflows/`;
    if (route.startsWith(runsPrefix) && route.endsWith('/runs')) {
      const workflow = route.slice(runsPrefix.length, route.length - '/runs'.length);
      const all = world.runs[workflow] ?? [];
      // Mimic the API filters, so tests that need a mismatch must bypass them.
      const filtered = all.filter(
        (run) =>
          run.event === url.searchParams.get('event') &&
          run.head_branch === url.searchParams.get('branch') &&
          run.head_sha === url.searchParams.get('head_sha'),
      );
      return Response.json({ total_count: filtered.length, workflow_runs: filtered });
    }
    const suitePrefix = `/repos/${REPO}/check-suites/`;
    if (route.startsWith(suitePrefix) && route.endsWith('/check-runs')) {
      const id = Number(route.slice(suitePrefix.length, route.length - '/check-runs'.length));
      const checks = world.suites[id] ?? [];
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '30');
      const slice = checks.slice((page - 1) * perPage, page * perPage);
      return Response.json({ total_count: checks.length, check_runs: slice });
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  }) as typeof fetch;
}

function prove(world: World, overrides: Record<string, string> = {}) {
  return provePromotion({
    repo: REPO,
    repoId: String(REPO_ID),
    headSha: SHA,
    headRepoId: String(REPO_ID),
    token: 'test-token',
    apiUrl: 'https://api.example.test',
    fetchImpl: fakeFetch(world),
    ...overrides,
  });
}

function setCheck(world: World, suite: number, name: string, patch: Partial<CheckRun>) {
  const checks = world.suites[suite] ?? [];
  world.suites[suite] = checks.map((check) =>
    check.name === name ? { ...check, ...patch } : check,
  );
}

describe('requiredEvidence', () => {
  it('covers all 9 required result checks from required-check-result.mjs', () => {
    const names = requiredEvidence().flatMap((entry) => entry.checks);
    for (const label of Object.values(LABELS)) {
      expect(names).toContain(label);
    }
    expect(Object.values(LABELS)).toHaveLength(9);
  });

  it('requires the suite jobs a push to test schedules, not only the result jobs', () => {
    const ci = requiredEvidence().find((entry) => entry.workflow === 'ci.yml');
    expect(ci?.checks).toEqual(
      expect.arrayContaining([
        'Unit Tests (suite)',
        'Build (suite)',
        'Drizzle Migrations (suite)',
        'E2E Smoke (suite)',
        'Accessibility (E2E) (suite)',
        'Visual Regression (E2E) (suite)',
      ]),
    );
    // Never run on a push to test; ci.yml runs them on a proven promotion.
    expect(ci?.checks).not.toContain('Integration Tests (suite)');
    expect(ci?.checks).not.toContain('Coverage (suite)');
    const docker = requiredEvidence().find((entry) => entry.workflow === 'docker.yml');
    expect(docker?.checks).toEqual(['Docker images']);
  });
});

describe('provePromotion', () => {
  it('proves a promotion whose exact SHA passed its push runs on test', async () => {
    const world = greenWorld();
    const result = await prove(world);
    expect(result).toEqual({ proven: true, reason: 'proven' });
    expect(world.calls.some((call) => call.includes('event=push'))).toBe(true);
    expect(world.calls.some((call) => call.includes('branch=test'))).toBe(true);
    expect(world.calls.some((call) => call.includes(`head_sha=${SHA}`))).toBe(true);
  });

  it('is unproven when there is no push run for the SHA', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [];
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('no push run');
  });

  it('is unproven when only the docker push run is missing', async () => {
    const world = greenWorld();
    world.runs['docker.yml'] = [];
    expect((await prove(world)).proven).toBe(false);
  });

  it('is unproven when the push run failed', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { conclusion: 'failure' })];
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('completed/failure');
  });

  it('is unproven when the push run was cancelled', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { conclusion: 'cancelled' })];
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('cancelled');
  });

  it('is unproven when the newest push run was cancelled even if an older one passed', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [
      greenRun('ci.yml', { id: 4000 }),
      greenRun('ci.yml', { id: 4001, conclusion: 'cancelled' }),
    ];
    expect((await prove(world)).proven).toBe(false);
  });

  it('is unproven when a re-run attempt failed after an earlier attempt passed', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { run_attempt: 2, conclusion: 'failure' })];
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('attempt 2');
    expect(result.reason).toContain('completed/failure');
  });

  it('is unproven when a re-run left a failed latest check under a required name', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { run_attempt: 2 })];
    const name = `${LABELS.unit} (suite)`;
    world.suites[101] = [
      ...(world.suites[101] ?? []),
      {
        name,
        status: 'completed',
        conclusion: 'failure',
        head_sha: SHA,
        app: { id: ACTIONS_APP_ID },
      },
    ];
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain(name);
  });

  it('proves a re-run attempt that passed after a failed first attempt', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { run_attempt: 2 })];
    const result = await prove(world);
    expect(result).toEqual({ proven: true, reason: 'proven' });
    const suiteCalls = world.calls.filter((call) => call.includes('/check-suites/'));
    expect(suiteCalls.length).toBeGreaterThan(0);
    for (const call of suiteCalls) expect(call).toContain('filter=latest');
  });

  it('is unproven when the push run is still in progress', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { status: 'in_progress', conclusion: null })];
    expect((await prove(world)).proven).toBe(false);
  });

  it('is unproven when the push run skipped its suites as sha-covered-by-pr', async () => {
    const world = greenWorld();
    // The run is green and every result check is green, but the suites skipped.
    for (const name of requiredEvidence()[0]?.checks ?? []) {
      if (name.endsWith(' (suite)')) setCheck(world, 101, name, { conclusion: 'skipped' });
    }
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('(suite)');
    expect(result.reason).toContain('skipped');
  });

  it('is unproven when one result check is not success', async () => {
    const world = greenWorld();
    setCheck(world, 101, 'Drizzle Migrations', { conclusion: 'neutral' });
    expect((await prove(world)).proven).toBe(false);
  });

  it('is unproven when a required check is missing from the run', async () => {
    const world = greenWorld();
    world.suites[101] = (world.suites[101] ?? []).filter((check) => check.name !== 'Build (suite)');
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('missing');
  });

  it('ignores a run on a different SHA', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { head_sha: OTHER_SHA })];
    expect((await prove(world)).proven).toBe(false);
  });

  it('refuses a run the API returns for a different SHA despite the filter', async () => {
    const world = greenWorld();
    const fetchImpl: typeof fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/runs')) {
        const workflow = url.pathname.endsWith('/docker.yml/runs') ? 'docker.yml' : 'ci.yml';
        return Response.json({
          total_count: 1,
          workflow_runs: [greenRun(workflow, { head_sha: OTHER_SHA })],
        });
      }
      return fakeFetch(world)(input);
    }) as typeof fetch;
    const result = await prove(world, {});
    expect(result.proven).toBe(true);
    const unfiltered = await provePromotion({
      repo: REPO,
      repoId: String(REPO_ID),
      headSha: SHA,
      headRepoId: String(REPO_ID),
      token: 't',
      apiUrl: 'https://api.example.test',
      fetchImpl,
    });
    expect(unfiltered.proven).toBe(false);
  });

  it('refuses checks that sit on a different SHA', async () => {
    const world = greenWorld();
    setCheck(world, 101, 'Unit Tests (suite)', { head_sha: OTHER_SHA });
    expect((await prove(world)).proven).toBe(false);
  });

  it('refuses a fork PR head before calling the API', async () => {
    const world = greenWorld();
    const result = await prove(world, { headRepoId: '424242' });
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('fork');
    expect(world.calls).toHaveLength(0);
  });

  it('refuses a push run whose head repository is a fork', async () => {
    const world = greenWorld();
    world.runs['ci.yml'] = [greenRun('ci.yml', { head_repository: { id: 424242 } })];
    expect((await prove(world)).proven).toBe(false);
  });

  it('refuses a run from another branch, event or workflow file', async () => {
    for (const patch of [
      { head_branch: 'main' },
      { event: 'pull_request' },
      { path: '.github/workflows/other.yml' },
    ] satisfies Partial<Run>[]) {
      const world = greenWorld();
      world.runs['ci.yml'] = [greenRun('ci.yml', patch)];
      expect((await prove(world)).proven).toBe(false);
    }
  });

  it('refuses checks from another app', async () => {
    const world = greenWorld();
    setCheck(world, 101, 'Unit Tests', { app: { id: 999 } });
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain(String(ACTIONS_APP_ID));
  });

  it('fails closed on an API error status', async () => {
    for (const failRoute of ['/actions/workflows/', '/check-suites/']) {
      const world = greenWorld();
      world.failRoute = failRoute;
      world.failStatus = 502;
      const result = await prove(world);
      expect(result.proven).toBe(false);
      expect(result.reason).toContain('502');
    }
  });

  it('fails closed on a network error', async () => {
    const world = greenWorld();
    world.throwOn = '/actions/workflows/';
    const result = await prove(world);
    expect(result.proven).toBe(false);
    expect(result.reason).toContain('network down');
  });

  it('fails closed on a malformed body', async () => {
    const fetchImpl = (async () => Response.json({ nope: true })) as unknown as typeof fetch;
    const result = await provePromotion({
      repo: REPO,
      repoId: String(REPO_ID),
      headSha: SHA,
      headRepoId: String(REPO_ID),
      token: 't',
      fetchImpl,
    });
    expect(result.proven).toBe(false);
  });

  it('pages through large check suites', async () => {
    const world = greenWorld();
    const filler: CheckRun[] = Array.from({ length: 150 }, (_, index) => ({
      name: `filler ${index}`,
      status: 'completed',
      conclusion: 'success',
      head_sha: SHA,
      app: { id: ACTIONS_APP_ID },
    }));
    world.suites[101] = [...filler, ...(world.suites[101] ?? [])];
    expect((await prove(world)).proven).toBe(true);
    expect(world.calls.some((call) => call.includes('page=2'))).toBe(true);
  });

  it('refuses bad inputs', async () => {
    const world = greenWorld();
    expect((await prove(world, { token: '' })).proven).toBe(false);
    expect((await prove(world, { headSha: 'A'.repeat(40) })).proven).toBe(false);
    expect((await prove(world, { headSha: 'abc' })).proven).toBe(false);
    expect((await prove(world, { repo: 'no-slash' })).proven).toBe(false);
    expect((await prove(world, { repoId: '', headRepoId: '' })).proven).toBe(false);
    expect(world.calls).toHaveLength(0);
  });
});

describe('formatResult and CLI', () => {
  it('prints exactly proven or one unproven line', () => {
    expect(formatResult({ proven: true, reason: 'proven' })).toBe('proven');
    expect(formatResult({ proven: false, reason: 'a\nb' })).toBe('unproven: a b');
    expect(isFullSha(SHA)).toBe(true);
  });

  it('prints unproven and exits 0 without a token (never crashes the changes job)', () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        REPO,
        REPO_ID: String(REPO_ID),
        HEAD_SHA: SHA,
        HEAD_REPO_ID: String(REPO_ID),
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('unproven: no API token');
  });
});
