import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appMatches,
  assertBound,
  assertCloseTarget,
  closeConclusion,
  run,
} from '../publish-check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workflowsDir = path.join(repoRoot, '.github/workflows');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');
const ref = (expr: string): string => ['$', `{{ ${expr} }}`].join('');

const ENVIRONMENT = 'security-gate-publisher';
const KEY_SECRET = 'SECURITY_GATE_APP_PRIVATE_KEY';
const APP_TOKEN_PIN = 'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1';
const OPEN_JOB = 'security-review-gate-app-open';
const CLOSE_JOB = 'security-review-gate-app';

/** Split a workflow into its top-level jobs, keyed by job id, without comment lines. */
function jobsOf(text: string): Map<string, string> {
  const jobs = new Map<string, string>();
  const start = text.indexOf('\njobs:\n');
  if (start === -1) return jobs;
  const lines = text.slice(start + '\njobs:\n'.length).split('\n');
  let id = '';
  let body: string[] = [];
  for (const line of lines) {
    // Comment lines between jobs belong to no job.
    if (/^\s*#/.test(line)) continue;
    const match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) {
      if (id) jobs.set(id, body.join('\n'));
      id = match[1] ?? '';
      body = [];
    } else if (/^\S/.test(line)) {
      break;
    } else {
      body.push(line);
    }
  }
  if (id) jobs.set(id, body.join('\n'));
  return jobs;
}

const review = read('.github/workflows/security-review-gate.yml');
const jobs = jobsOf(review);
const gate = jobs.get('security-review-gate') ?? '';
const opener = jobs.get(OPEN_JOB) ?? '';
const closer = jobs.get(CLOSE_JOB) ?? '';

/** The publish-check argv a job runs, with "$VAR" taken from env. */
function publishArgv(job: string, env: Record<string, string>): string[] {
  const joined = job.replace(/\\\n\s*/g, ' ');
  const line = /node scripts\/ci\/publish-check\.mjs ([^\n]+)/.exec(joined)?.[1] ?? '';
  const argv: string[] = [];
  for (const token of line.match(/"[^"]*"|\S+/g) ?? []) {
    const bare = token.startsWith('"') ? token.slice(1, -1) : token;
    argv.push(bare.replace(/\$([A-Z_]+)/g, (_m, name: string) => env[name] ?? ''));
  }
  return argv;
}

describe('option A stage 2: App publish beside the unchanged 15368 publish', () => {
  it('has the gate job, the App opener and the App closer', () => {
    expect([...jobs.keys()]).toEqual(['security-review-gate', OPEN_JOB, CLOSE_JOB]);
  });

  it('keeps the GitHub Actions (15368) publish as today', () => {
    expect(review).toContain(
      '\npermissions:\n  contents: read\n  pull-requests: read\n  checks: write\n',
    );
    expect(gate).toContain('- name: Open check run on the exact head');
    expect(gate).toContain(
      'run: node scripts/ci/publish-check.mjs open --name "Security review gate" --sha "$HEAD_SHA"',
    );
    const close = gate.slice(gate.indexOf('- name: Close check run'));
    expect(close).toContain('if: always()');
    expect(close).toContain(`GH_TOKEN: ${ref('secrets.GITHUB_TOKEN')}`);
    expect(close).toContain('publish-check.mjs close --name "Security review gate"');
    for (const marker of [
      'SECURITY_GATE_',
      ENVIRONMENT,
      'environment:',
      'EXPECT_APP_ID',
      'outputs:',
      '--opened',
    ]) {
      expect(gate.includes(marker)).toBe(false);
    }
  });

  it('opens the App check early, in parallel with the gate', () => {
    expect(opener.includes('needs:')).toBe(false);
    expect(opener).toContain("\n    if: github.event.workflow_run.event == 'pull_request'\n");
    expect(opener).toContain(
      'publish-check.mjs open --name "Security review gate" --sha "$HEAD_SHA"',
    );
    expect(opener).toContain(`check_id: ${ref('steps.open.outputs.check_id')}`);
  });

  it('closes the same check always, after both the opener and the gate', () => {
    expect(closer).toContain(`\n    needs: [security-review-gate, ${OPEN_JOB}]\n`);
    expect(closer).toContain(
      "\n    if: always() && github.event.workflow_run.event == 'pull_request'\n",
    );
    expect(closer).toContain(`GATE_RESULT: ${ref('needs.security-review-gate.result')}`);
    expect(closer).toContain(`OPEN_RESULT: ${ref(`needs.${OPEN_JOB}.result`)}`);
    expect(closer).toContain(`CHECK_ID: ${ref(`needs.${OPEN_JOB}.outputs.check_id`)}`);
    expect(
      publishArgv(closer, { HEAD_SHA: 'H', GATE_RESULT: 'G', OPEN_RESULT: 'O', CHECK_ID: '7' }),
    ).toEqual([
      'close',
      '--name',
      'Security review gate',
      '--sha',
      'H',
      '--outcome',
      'G',
      '--opened',
      'O',
      '--id',
      '7',
    ]);
  });

  it.each([
    [OPEN_JOB, opener],
    [CLOSE_JOB, closer],
  ])(
    '%s isolates the key: fixed environment, no token permissions, no dependencies',
    (_id, job) => {
      expect(job).toContain(`\n    environment: ${ENVIRONMENT}\n`);
      expect(job).toContain('\n    permissions: {}\n');
      expect(job.includes('environment: $')).toBe(false);
      expect(job.includes('secrets[')).toBe(false);
      for (const banned of [
        'pnpm',
        'npm ',
        'npx',
        'tsup',
        'REVIEW_RECEIPT',
        'secrets.GITHUB_TOKEN',
        'github.token',
        'actions/checkout',
        'upload-artifact',
        'download-artifact',
        'GITHUB_OUTPUT',
        'echo "$GH_TOKEN',
      ]) {
        expect(job.includes(banned)).toBe(false);
      }
      const secrets = job.match(/secrets\.[A-Za-z0-9_]+/g) ?? [];
      expect(new Set(secrets)).toEqual(new Set([`secrets.${KEY_SECRET}`]));
      expect(job.match(/node [^\s]+/g) ?? []).toEqual(['node scripts/ci/publish-check.mjs']);
      // Unauthenticated fetch of exactly one file at workflow_sha.
      expect(job).toContain(`WORKFLOW_SHA: ${ref('github.workflow_sha')}`);
      expect(job).toContain(
        'git -c credential.helper= fetch -q --depth 1 --filter=blob:none --no-tags origin "$WORKFLOW_SHA"',
      );
      expect(job).toContain(
        'git -c credential.helper= checkout -q FETCH_HEAD -- scripts/ci/publish-check.mjs',
      );
      // The fetched commit is compared to workflow_sha before the checkout.
      const guard = job.indexOf(`fetched="$(git rev-parse 'FETCH_HEAD^{commit}')"`);
      expect(guard).toBeGreaterThan(job.indexOf('fetch -q --depth 1'));
      expect(guard).toBeLessThan(job.indexOf('checkout -q FETCH_HEAD'));
      expect(job).toContain('if [ "$fetched" != "$WORKFLOW_SHA" ]; then');
    },
  );

  it.each([
    [OPEN_JOB, opener],
    [CLOSE_JOB, closer],
  ])('%s fails closed on empty settings and on any ref but test, before minting', (_id, job) => {
    expect(job).toContain(`APP_ID: ${ref('vars.SECURITY_GATE_APP_ID')}`);
    expect(job).toContain(`APP_KEY: ${ref(`secrets.${KEY_SECRET}`)}`);
    expect(job).toContain('if [ -z "$APP_KEY" ]; then');
    expect(job).toContain('if ! [[ "$APP_ID" =~ ^[0-9]+$ ]]; then');
    expect(job).toContain('if ! [[ "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]; then');
    expect(job).toContain('if [ "$RUN_REF" != "refs/heads/test" ]; then');
    expect(job.indexOf('Require gate publisher configuration')).toBeLessThan(
      job.indexOf(APP_TOKEN_PIN),
    );
  });

  it.each([
    [OPEN_JOB, opener],
    [CLOSE_JOB, closer],
  ])('%s mints a repo-scoped checks-only token and binds to the App and head', (_id, job) => {
    expect(job).toContain(`uses: ${APP_TOKEN_PIN}`);
    expect(job).toContain(`owner: ${ref('github.repository_owner')}`);
    expect(job).toContain(`repositories: ${ref('github.event.repository.name')}`);
    expect(job.match(/permission-[a-z-]+:/g)).toEqual(['permission-checks:']);
    expect(job).toContain('permission-checks: write');
    expect(job).toContain(`GH_TOKEN: ${ref('steps.app-token.outputs.token')}`);
    expect(job).toContain(`EXPECT_APP_ID: ${ref('vars.SECURITY_GATE_APP_ID')}`);
    expect(job).toContain(`HEAD_SHA: ${ref('github.event.workflow_run.head_sha')}`);
  });
});

describe('the gate environment has exactly two consumers, both in the workflow_run file', () => {
  it('is referenced only by the App opener and closer', () => {
    const consumers: string[] = [];
    for (const file of readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f))) {
      const text = readFileSync(path.join(workflowsDir, file), 'utf8');
      for (const [id, body] of jobsOf(text)) {
        if (
          body.includes(ENVIRONMENT) ||
          body.includes(KEY_SECRET) ||
          body.includes('SECURITY_GATE_')
        ) {
          consumers.push(`${file}#${id}`);
        }
      }
      const preamble = text.slice(0, Math.max(0, text.indexOf('\njobs:\n')));
      expect(preamble.includes(KEY_SECRET)).toBe(false);
    }
    expect(consumers).toEqual([
      `security-review-gate.yml#${OPEN_JOB}`,
      `security-review-gate.yml#${CLOSE_JOB}`,
    ]);
    expect(review).toContain('on:\n  workflow_run:\n');
    expect(review.includes('workflow_dispatch')).toBe(false);
  });
});

describe('publish-check App binding', () => {
  it('accepts only the expected App when one is expected', () => {
    expect(appMatches({ app: { id: 42 } }, '42')).toBe(true);
    expect(appMatches({ app: { id: 15368 } }, '42')).toBe(false);
    expect(appMatches({ app: { id: '42' } }, '42')).toBe(false);
    expect(appMatches({}, '42')).toBe(false);
    expect(appMatches({ app: { id: 42 } }, 'x')).toBe(false);
    expect(appMatches({ app: { id: 15368 } }, '')).toBe(true);
  });

  it('binds an App check run to the exact head', () => {
    const sha = 'a'.repeat(40);
    expect(() => assertBound({ app: { id: 42 }, head_sha: sha }, '42', sha)).not.toThrow();
    expect(() => assertBound({ app: { id: 42 }, head_sha: 'b'.repeat(40) }, '42', sha)).toThrow();
    expect(() => assertBound({ app: { id: 7 }, head_sha: sha }, '42', sha)).toThrow();
    expect(() =>
      assertBound({ app: { id: 15368 }, head_sha: 'b'.repeat(40) }, '', sha),
    ).not.toThrow();
  });

  it('is success only when the opener and the gate both succeeded', () => {
    expect(closeConclusion({ outcome: 'success', opened: 'success' })).toBe('success');
    for (const [outcome, opened] of [
      ['failure', 'success'],
      ['cancelled', 'success'],
      ['skipped', 'success'],
      ['', 'success'],
      ['success', 'failure'],
      ['success', 'cancelled'],
      ['success', 'skipped'],
      ['success', ''],
    ]) {
      expect(closeConclusion({ outcome: outcome ?? '', opened })).toBe('failure');
    }
    expect(closeConclusion({ outcome: 'success', opened: undefined })).toBe('success');
  });

  it('keeps the opener rule ahead of the resolve and skip base rules', () => {
    for (const opened of ['failure', 'cancelled', 'skipped', '']) {
      expect(
        closeConclusion({
          outcome: 'success',
          opened,
          resolveOutcome: 'success',
          base: 'main',
          skipBases: 'main',
        }),
      ).toBe('failure');
      expect(
        closeConclusion({ outcome: 'success', opened, resolveOutcome: 'success', base: 'test' }),
      ).toBe('failure');
    }
    expect(
      closeConclusion({ outcome: 'success', opened: 'success', resolveOutcome: 'failure' }),
    ).toBe('failure');
    expect(
      closeConclusion({
        outcome: 'success',
        opened: 'success',
        resolveOutcome: 'success',
        base: 'test',
        skipBases: 'main',
      }),
    ).toBe('success');
  });
});

/**
 * Fake Checks API: check runs are owned by the App the token belongs to, and
 * the context state is the newest App check run on the head.
 */
type FakeRun = {
  id: number;
  name: string;
  app: { id: number };
  head_sha: string;
  status: string;
  conclusion: string | null;
};

function fakeGitHub(appId: number) {
  const runs: FakeRun[] = [];
  let failNext = false;
  const fetchImpl = async (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ) => {
    if (failNext || init.headers.Authorization !== 'Bearer app-token') {
      failNext = false;
      return { ok: false, status: 502, json: async () => ({}) };
    }
    const body = init.body === undefined ? {} : JSON.parse(init.body);
    const match = /\/check-runs(?:\/(\d+))?$/.exec(url);
    if (init.method === 'POST') {
      const created: FakeRun = {
        id: runs.length + 1000,
        name: body.name,
        app: { id: appId },
        head_sha: body.head_sha,
        status: body.status,
        conclusion: body.conclusion ?? null,
      };
      runs.push(created);
      return { ok: true, status: 201, json: async () => created };
    }
    const existing = runs.find((r) => String(r.id) === match?.[1]);
    if (!existing) return { ok: false, status: 404, json: async () => ({}) };
    if (init.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ...existing }) };
    }
    existing.status = body.status;
    existing.conclusion = body.conclusion;
    return { ok: true, status: 200, json: async () => existing };
  };
  return {
    fetchImpl,
    failNextCall: () => {
      failNext = true;
    },
    /** What the required context shows for this head: the newest App check run. */
    context: (sha: string): string => {
      const newest = runs.filter((r) => r.head_sha === sha && r.app.id === appId).at(-1);
      if (!newest) return 'missing';
      return newest.status === 'completed' ? String(newest.conclusion) : 'pending';
    },
  };
}

describe('same-head re-evaluation never lets a prior App PASS stand', () => {
  const HEAD = 'c'.repeat(40);
  const APP = 4242;
  const baseEnv = {
    GH_TOKEN: 'app-token',
    EXPECT_APP_ID: String(APP),
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '1',
    HEAD_SHA: HEAD,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function harness() {
    const gh = fakeGitHub(APP);
    vi.stubGlobal('fetch', gh.fetchImpl);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const outDir = mkdtempSync(path.join(tmpdir(), 'gate-app-'));
    let n = 0;
    /** Run the opener job's publish step; returns its job result and check id output. */
    const openJob = async (env: Record<string, string> = baseEnv) => {
      const out = path.join(outDir, `out-${n++}`);
      try {
        await run(publishArgv(opener, env), { ...env, GITHUB_OUTPUT: out });
        const id = /check_id=(\d+)/.exec(readFileSync(out, 'utf8'))?.[1] ?? '';
        return { result: 'success', id };
      } catch {
        return { result: 'failure', id: '' };
      }
    };
    /** Run the closer job's publish step with the job results the runner would pass. */
    const closeJob = async (gateResult: string, open: { result: string; id: string }) => {
      const env = {
        ...baseEnv,
        GATE_RESULT: gateResult,
        OPEN_RESULT: open.result,
        CHECK_ID: open.id,
      };
      try {
        return (await run(publishArgv(closer, env), env)).conclusion;
      } catch {
        return 'publish-failed';
      }
    };
    return { gh, openJob, closeJob };
  }

  it('receipt revoked: the context goes pending at the start and ends failure', async () => {
    const { gh, openJob, closeJob } = harness();
    expect(await closeJob('success', await openJob())).toBe('success');
    expect(gh.context(HEAD)).toBe('success');
    // Receipt revoked, PR Event Relay re-run on the same head.
    const open = await openJob();
    expect(gh.context(HEAD)).toBe('pending');
    // The gate job takes minutes; the prior PASS no longer counts meanwhile.
    expect(await closeJob('failure', open)).toBe('failure');
    expect(gh.context(HEAD)).toBe('failure');
  });

  it('gate FAIL plus a publish failure in the closer leaves the context pending', async () => {
    const { gh, openJob, closeJob } = harness();
    await closeJob('success', await openJob());
    const open = await openJob();
    gh.failNextCall();
    expect(await closeJob('failure', open)).toBe('publish-failed');
    expect(gh.context(HEAD)).toBe('pending');
  });

  it('closer never runs (cancel, mint error, missing key) leaves the context pending', async () => {
    const { gh, openJob, closeJob } = harness();
    await closeJob('success', await openJob());
    await openJob();
    expect(gh.context(HEAD)).toBe('pending');
  });

  it('opener failed: the closer posts a completed failure even when the gate passed', async () => {
    const { gh, openJob, closeJob } = harness();
    await closeJob('success', await openJob());
    gh.failNextCall();
    const open = await openJob();
    expect(open.result).toBe('failure');
    expect(await closeJob('success', open)).toBe('failure');
    expect(gh.context(HEAD)).toBe('failure');
  });

  it('known residual: if no App call can succeed at all, the prior PASS on that head stays', async () => {
    const { gh, openJob, closeJob } = harness();
    await closeJob('success', await openJob());
    gh.failNextCall();
    const open = await openJob();
    gh.failNextCall();
    expect(await closeJob('failure', open)).toBe('publish-failed');
    // Nothing can write as the App, so the newest App check is the old PASS.
    // Design 5.1 and the owner steps treat a red App job as a stop.
    expect(gh.context(HEAD)).toBe('success');
  });
});

describe('App close by id validates the target check run before any PATCH', () => {
  const HEAD = 'd'.repeat(40);
  const APP = 4242;
  const ID = '777';
  const env = {
    GH_TOKEN: 'app-token',
    EXPECT_APP_ID: String(APP),
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '1',
  };
  const argv = [
    'close',
    '--name',
    'Security review gate',
    '--sha',
    HEAD,
    '--outcome',
    'success',
    '--opened',
    'success',
    '--id',
    ID,
  ];
  const openRun = () => ({
    id: Number(ID),
    name: 'Security review gate',
    app: { id: APP },
    head_sha: HEAD,
    status: 'in_progress',
    conclusion: null,
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Stub the Checks API with one existing check run; count every call by method. */
  function stub(existing: Record<string, unknown>) {
    const calls: { method: string; url: string }[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
      calls.push({ method: init.method, url });
      if (init.method === 'GET') return { ok: true, status: 200, json: async () => existing };
      const body = init.body === undefined ? {} : JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...existing, status: body.status, conclusion: body.conclusion }),
      };
    });
    return {
      calls,
      patches: () => calls.filter((c) => c.method === 'PATCH').length,
      writes: () => calls.filter((c) => c.method !== 'GET').length,
    };
  }

  it('positive: the App own open gate check on the exact head is read once, then patched once', async () => {
    const api = stub(openRun());
    const result = await run(argv, env);
    expect(result).toEqual({ mode: 'close', id: Number(ID), conclusion: 'success' });
    expect(api.calls.map((c) => c.method)).toEqual(['GET', 'PATCH']);
    expect(api.calls[0]?.url).toBe(`https://api.github.com/repos/o/r/check-runs/${ID}`);
  });

  it.each([
    ['mismatched head', { head_sha: 'e'.repeat(40) }, /not on the expected head/],
    ['foreign app', { app: { id: 15368 } }, /unexpected app/],
    ['wrong name', { name: 'Trusted gate judge' }, /not the Security review gate/],
    ['already completed', { status: 'completed', conclusion: 'success' }, /already completed/],
  ])('%s: throws with zero PATCH calls', async (_label, change, message) => {
    const api = stub({ ...openRun(), ...change });
    await expect(run(argv, env)).rejects.toThrow(message);
    expect(api.patches()).toBe(0);
    expect(api.writes()).toBe(0);
    expect(api.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('a GET for another id, a missing status or a failed read writes nothing', async () => {
    const other = stub({ ...openRun(), id: 778 });
    await expect(run(argv, env)).rejects.toThrow(/does not match --id/);
    expect(other.writes()).toBe(0);
    vi.unstubAllGlobals();
    const noStatus = stub({ ...openRun(), status: undefined });
    await expect(run(argv, env)).rejects.toThrow(/already completed or has no status/);
    expect(noStatus.writes()).toBe(0);
    vi.unstubAllGlobals();
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { method: string }) => {
      calls.push(init.method);
      return { ok: false, status: 404, json: async () => ({}) };
    });
    await expect(run(argv, env)).rejects.toThrow(/github api returned 404/);
    expect(calls).toEqual(['GET']);
  });

  it('an App close by id for any other gate name is refused before any call', async () => {
    const api = stub(openRun());
    const judge = [...argv];
    judge[2] = 'Trusted gate judge';
    await expect(run(judge, env)).rejects.toThrow(/only for the Security review gate/);
    expect(api.calls).toEqual([]);
  });

  it('without EXPECT_APP_ID the GitHub Actions close by id is unchanged: one PATCH, no GET', async () => {
    const api = stub({ ...openRun(), app: { id: 15368 } });
    const { EXPECT_APP_ID: _unused, ...actionsEnv } = env;
    await run(argv, actionsEnv);
    expect(api.calls.map((c) => c.method)).toEqual(['PATCH']);
  });

  it('assertCloseTarget needs an expected app id and accepts only the exact open gate check', () => {
    expect(() => assertCloseTarget(openRun(), String(APP), HEAD, ID)).not.toThrow();
    expect(() => assertCloseTarget(openRun(), '', HEAD, ID)).toThrow(/expected app id/);
    expect(() => assertCloseTarget(openRun(), String(APP), HEAD, '778')).toThrow(/--id/);
    expect(() => assertCloseTarget(undefined, String(APP), HEAD, ID)).toThrow();
  });
});

/** The run script of one named step in a job. */
function stepScript(job: string, stepName: string): string {
  const start = job.indexOf(`- name: ${stepName}`);
  const lines = job
    .slice(job.indexOf('run: |', start) + 'run: |'.length)
    .split('\n')
    .slice(1);
  const body: string[] = [];
  for (const line of lines) {
    if (line.trim() !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

describe('the unauthenticated script fetch fails closed on a commit mismatch', () => {
  const FETCH_STEP = 'Fetch publish-check.mjs from workflow_sha without credentials';
  const WORKFLOW_SHA = 'e'.repeat(40);

  function runFetch(job: string, fetched: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'gate-fetch-'));
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'git.log');
    spawnSync('mkdir', ['-p', bin, path.join(dir, 'work')]);
    // Fake git: records every call, and rev-parse answers FAKE_FETCHED.
    writeFileSync(
      path.join(bin, 'git'),
      '#!/usr/bin/env bash\necho "$*" >> "$GIT_LOG"\ncase "$*" in *rev-parse*) echo "$FAKE_FETCHED";; esac\nexit 0\n',
    );
    chmodSync(path.join(bin, 'git'), 0o755);
    const result = spawnSync('bash', ['-e', '-c', stepScript(job, FETCH_STEP)], {
      cwd: path.join(dir, 'work'),
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        GIT_LOG: log,
        FAKE_FETCHED: fetched,
        REPO: 'o/r',
        WORKFLOW_SHA,
      },
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    return { status: result.status, out: `${result.stdout}${result.stderr}`, calls };
  }

  it.each([
    [OPEN_JOB, opener],
    [CLOSE_JOB, closer],
  ])('%s checks out the script only when FETCH_HEAD is workflow_sha', (_id, job) => {
    const ok = runFetch(job, WORKFLOW_SHA);
    expect(ok.status).toBe(0);
    expect(ok.calls).toContain('checkout -q FETCH_HEAD -- scripts/ci/publish-check.mjs');

    const bad = runFetch(job, 'f'.repeat(40));
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('::error::fetched commit');
    expect(bad.calls.includes('checkout')).toBe(false);
  });
});
