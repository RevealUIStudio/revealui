import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertCloseTarget, parseArgs, run } from '../publish-check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');
const ref = (expr: string): string => ['$', `{{ ${expr} }}`].join('');

const NAME = 'Client / prospect name leak scan';
const GATE = 'Security review gate';
const JUDGE = 'Trusted gate judge';
const HEAD = 'a'.repeat(40);
const APP = 5992130;
const ID = '901';
const PUBLISHER = '.github/workflows/check-client-leaks-publisher.yml';
const APP_TOKEN_PIN = 'actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc';

const env = {
  GH_TOKEN: 'app-token',
  EXPECT_APP_ID: String(APP),
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_RUN_ID: '77',
  GITHUB_SERVER_URL: 'https://github.com',
};

type Call = { method: string; url: string; body: Record<string, unknown> };

const dirs: string[] = [];
function outFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'leak-app-'));
  dirs.push(dir);
  return path.join(dir, 'github-output');
}
function summaryFile(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'leak-app-'));
  dirs.push(dir);
  const file = path.join(dir, 'scan.log');
  writeFileSync(file, text);
  return file;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const openRun = (name = NAME) => ({
  id: Number(ID),
  name,
  app: { id: APP },
  head_sha: HEAD,
  status: 'in_progress',
  conclusion: null,
});

/** Stub the Checks API with one existing check run and record every call. */
function stub(existing: Record<string, unknown> = openRun(), createdApp = APP) {
  const calls: Call[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    const body = init.body === undefined ? {} : JSON.parse(init.body);
    calls.push({ method: init.method, url, body });
    if (init.method === 'GET') return { ok: true, status: 200, json: async () => existing };
    if (init.method === 'POST') {
      return {
        ok: true,
        status: 201,
        json: async () => ({ ...body, id: Number(ID), app: { id: createdApp } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ...existing, status: body.status, conclusion: body.conclusion }),
    };
  });
  return {
    calls,
    methods: () => calls.map((c) => c.method),
    writes: () => calls.filter((c) => c.method !== 'GET').length,
  };
}

const closeArgv = (name = NAME, outcome = 'success') => [
  'close',
  '--name',
  name,
  '--sha',
  HEAD,
  '--outcome',
  outcome,
  '--id',
  ID,
];

describe('commit status mode from the previous publisher is gone', () => {
  it('rejects --publish for every gate name', () => {
    for (const name of [NAME, GATE, JUDGE]) {
      expect(() =>
        parseArgs(['open', '--name', name, '--sha', HEAD, '--publish', 'status']),
      ).toThrow(/--publish is not supported/);
    }
  });

  it('no workflow passes --publish status', () => {
    for (const file of [
      PUBLISHER,
      '.github/workflows/security-review-gate.yml',
      '.github/workflows/trusted-gate-judge.yml',
    ]) {
      expect(read(file).includes('--publish')).toBe(false);
    }
  });
});

describe('leak scan App open', () => {
  it('creates an in_progress check run as the App and writes check_id', async () => {
    const api = stub();
    const out = outFile();
    const result = await run(['open', '--name', NAME, '--sha', HEAD], {
      ...env,
      GITHUB_OUTPUT: out,
    });
    expect(result).toEqual({ mode: 'open', id: Number(ID) });
    expect(api.methods()).toEqual(['POST']);
    expect(api.calls[0]?.url).toBe('https://api.github.com/repos/o/r/check-runs');
    expect(api.calls[0]?.body).toMatchObject({ name: NAME, head_sha: HEAD, status: 'in_progress' });
    expect(readFileSync(out, 'utf8')).toBe(`check_id=${ID}\n`);
  });

  it('fails when the created check run belongs to another app', async () => {
    const api = stub(openRun(), 15368);
    const out = outFile();
    await expect(
      run(['open', '--name', NAME, '--sha', HEAD], { ...env, GITHUB_OUTPUT: out }),
    ).rejects.toThrow(/unexpected app/);
    expect(api.methods()).toEqual(['POST']);
  });
});

describe('leak scan App close by id validates the target before any PATCH', () => {
  it('positive: reads the App own open leak scan check once, then patches it once', async () => {
    const api = stub();
    const summary = summaryFile('No client or prospect names found in the pull request head.\n');
    const result = await run([...closeArgv(), '--summary-file', summary], env);
    expect(result).toEqual({ mode: 'close', id: Number(ID), conclusion: 'success' });
    expect(api.methods()).toEqual(['GET', 'PATCH']);
    expect(api.calls[0]?.url).toBe(`https://api.github.com/repos/o/r/check-runs/${ID}`);
    expect(api.calls[1]?.body).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it.each([
    'failure',
    'skipped',
    'cancelled',
    '',
  ])('scan outcome %j closes the check as failure', async (outcome) => {
    const api = stub();
    const result = await run(closeArgv(NAME, outcome), env);
    expect(result.conclusion).toBe('failure');
    expect(api.calls[1]?.body).toMatchObject({ conclusion: 'failure' });
  });

  it.each([
    ['mismatched head', { head_sha: 'b'.repeat(40) }, /not on the expected head/],
    ['foreign app', { app: { id: 15368 } }, /unexpected app/],
    ['the Security review gate check', { name: GATE }, /not the Client \/ prospect name leak scan/],
    ['another check', { name: JUDGE }, /not the Client \/ prospect name leak scan/],
    ['already completed', { status: 'completed', conclusion: 'success' }, /already completed/],
    ['another id', { id: 902 }, /does not match --id/],
  ])('%s: throws with zero writes', async (_label, change, message) => {
    const api = stub({ ...openRun(), ...change });
    await expect(run(closeArgv(), env)).rejects.toThrow(message);
    expect(api.methods()).toEqual(['GET']);
    expect(api.writes()).toBe(0);
  });

  it('the Security review gate close by id still refuses a leak scan check run', async () => {
    const api = stub(openRun(NAME));
    await expect(run(closeArgv(GATE), env)).rejects.toThrow(/not the Security review gate/);
    expect(api.methods()).toEqual(['GET']);
  });

  it('an App close by id for the Trusted gate judge is refused before any call', async () => {
    const api = stub(openRun(JUDGE));
    await expect(run(closeArgv(JUDGE), env)).rejects.toThrow(/only for the Security review gate/);
    expect(api.calls).toEqual([]);
  });

  it('assertCloseTarget accepts the leak scan name only for a leak scan check run', () => {
    expect(() => assertCloseTarget(openRun(), String(APP), HEAD, ID, NAME)).not.toThrow();
    expect(() => assertCloseTarget(openRun(GATE), String(APP), HEAD, ID, NAME)).toThrow(
      /not the Client \/ prospect name leak scan/,
    );
    expect(() => assertCloseTarget(openRun(JUDGE), String(APP), HEAD, ID, JUDGE)).toThrow(
      /not an App close by id name/,
    );
    expect(() => assertCloseTarget(openRun(), '', HEAD, ID, NAME)).toThrow(/expected app id/);
  });
});

describe('leak scan publisher workflow publishes as the gate publisher App', () => {
  const publisher = read(PUBLISHER);
  const gate = read('.github/workflows/security-review-gate.yml');
  const step = (name: string): string => {
    const start = publisher.indexOf(`- name: ${name}`);
    expect(start).toBeGreaterThan(-1);
    const next = publisher.indexOf('\n      - ', start + 1);
    return publisher.slice(start, next === -1 ? undefined : next);
  };

  it('gives GITHUB_TOKEN read permissions only', () => {
    expect(publisher).toContain('\npermissions:\n  contents: read\n');
    expect(publisher).toContain('  pull-requests: read\n');
    expect(publisher.includes('statuses: write')).toBe(false);
    expect(publisher.includes('\n  checks: write')).toBe(false);
    expect(publisher.match(/^\s*(?!permission-)[a-z-]+: write$/gm)).toBeNull();
  });

  it('uses the same environment, App settings and pinned token action as the gate App leg', () => {
    expect(publisher).toContain('\n    environment: security-gate-publisher\n');
    const mint = step('Mint gate publisher App token (this repository, checks write only)');
    expect(mint).toContain(`uses: ${APP_TOKEN_PIN}`);
    expect(gate).toContain(`uses: ${APP_TOKEN_PIN}`);
    for (const line of [
      `app-id: ${ref('vars.SECURITY_GATE_APP_ID')}`,
      `private-key: ${ref('secrets.SECURITY_GATE_APP_PRIVATE_KEY')}`,
      `owner: ${ref('github.repository_owner')}`,
      `repositories: ${ref('github.event.repository.name')}`,
      'permission-checks: write',
    ]) {
      expect(mint).toContain(line);
      expect(gate).toContain(line);
    }
    expect(publisher.match(/permission-[a-z-]+:/g)).toEqual(['permission-checks:']);
    expect(publisher.split('create-github-app-token').length - 1).toBe(1);
  });

  it('fails closed on a ref other than test and on missing App settings before minting', () => {
    const confirm = step('Confirm the environment admitted this run from test');
    expect(confirm).toContain('if [ "$RUN_REF" != "refs/heads/test" ]; then');
    const require = step('Require gate publisher configuration');
    expect(require).toContain('if ! [[ "$APP_ID" =~ ^[0-9]+$ ]]; then');
    expect(require).toContain('if [ -z "$APP_KEY" ]; then');
    expect(publisher.indexOf('Require gate publisher configuration')).toBeLessThan(
      publisher.indexOf(APP_TOKEN_PIN),
    );
  });

  it('opens as the App before resolving, bound to the App id', () => {
    const open = step('Open check run as the App on the exact head');
    expect(open.includes('if:')).toBe(false);
    expect(open).toContain(`GH_TOKEN: ${ref('steps.app-token.outputs.token')}`);
    expect(open).toContain(`EXPECT_APP_ID: ${ref('vars.SECURITY_GATE_APP_ID')}`);
    expect(open).toContain(
      `run: node scripts/ci/publish-check.mjs open --name "${NAME}" --sha "$HEAD_SHA"`,
    );
    expect(publisher.indexOf(APP_TOKEN_PIN)).toBeLessThan(
      publisher.indexOf('publish-check.mjs open'),
    );
    expect(publisher.indexOf('publish-check.mjs open')).toBeLessThan(
      publisher.indexOf('node scripts/ci/resolve-relay-pr.mjs'),
    );
  });

  it('closes that same check id as the App whenever the open succeeded', () => {
    const close = step('Close check run as the App');
    expect(close).toContain("if: always() && steps.open.conclusion == 'success'");
    expect(close).toContain(`GH_TOKEN: ${ref('steps.app-token.outputs.token')}`);
    expect(close).toContain(`EXPECT_APP_ID: ${ref('vars.SECURITY_GATE_APP_ID')}`);
    expect(close).toContain(`CHECK_ID: ${ref('steps.open.outputs.check_id')}`);
    expect(close).toContain(`OUTCOME: ${ref('steps.scan.outcome')}`);
    expect(close).toContain(`publish-check.mjs close --name "${NAME}" --sha "$HEAD_SHA"`);
    expect(close).toContain('--id "$CHECK_ID"');
    expect(close).toContain('--summary-file "$RUNNER_TEMP/scan.log"');
  });

  it('keeps GITHUB_TOKEN for the resolver and the App token for open and close only', () => {
    const resolve = step('Resolve pull request from the relay run');
    expect(resolve).toContain(`GH_TOKEN: ${ref('secrets.GITHUB_TOKEN')}`);
    expect(publisher.split(ref('steps.app-token.outputs.token')).length - 1).toBe(2);
    expect(publisher.split(ref('secrets.GITHUB_TOKEN')).length - 1).toBe(1);
    const secrets = publisher.match(/secrets\.[A-Za-z0-9_]+/g) ?? [];
    expect(new Set(secrets)).toEqual(
      new Set([
        'secrets.SECURITY_GATE_APP_PRIVATE_KEY',
        'secrets.GITHUB_TOKEN',
        'secrets.CLIENT_LEAK_PATTERNS',
      ]),
    );
  });

  it('stays one job, so a rerun opens a fresh check and closes that one', () => {
    const jobs = publisher.slice(publisher.indexOf('\njobs:\n'));
    expect(jobs.match(/^ {2}[A-Za-z0-9_-]+:$/gm)).toEqual(['  client-leak-scan:']);
    expect(publisher.includes('needs:')).toBe(false);
  });
});
