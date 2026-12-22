import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPacket,
  classifyJob,
  cleanLog,
  excerptLog,
  fetchRunInput,
  JSON_FILE,
  MARKDOWN_FILE,
  main,
  readOnlyGet,
  redactSecrets,
  renderJson,
  renderMarkdown,
} from '../ci-failure-packet.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.resolve(here, '../ci-failure-packet.ts');
const source = readFileSync(script, 'utf8');
const EM_DASH = String.fromCharCode(0x2014);

// Fabricated values only. None of these is a real credential.
const FAKE = {
  ghToken: 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
  fineGrained: 'github_pat_' + '11ABCDEFG0' + 'abcdefghijklmnopqrstuvwxyz0123456789',
  stripe: 'sk_' + 'test_' + 'FAKEFAKEFAKEFAKEFAKE1234',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiJmYWtlIn0.' + 'c2lnbmF0dXJlZmFrZQ',
  dbPassword: 'fakeDbPassw0rd',
  aws: 'AKIA' + 'FAKEFAKEFAKEFAKE',
};

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'ci-failure-packet-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function job(
  name: string,
  log: string,
  conclusion = 'failure',
  steps: Array<{ name: string; conclusion: string }> = [],
) {
  return { id: 1, name, conclusion, html_url: 'https://example.invalid/job/1', steps, log };
}

describe('redaction', () => {
  it('redacts GitHub tokens and fine-grained PATs', () => {
    const out = redactSecrets(`token ${FAKE.ghToken} and ${FAKE.fineGrained}`);
    expect(out).not.toContain(FAKE.ghToken);
    expect(out).not.toContain(FAKE.fineGrained);
    expect(out).toContain('[REDACTED github-token]');
  });

  it('redacts prefixed API keys, AWS ids, and JWTs', () => {
    const out = redactSecrets([FAKE.stripe, FAKE.aws, FAKE.jwt].join(' '));
    expect(out).not.toContain(FAKE.stripe);
    expect(out).not.toContain(FAKE.aws);
    expect(out).not.toContain(FAKE.jwt);
  });

  it('redacts URL passwords but keeps the user and host', () => {
    const out = redactSecrets(`postgres://appuser:${FAKE.dbPassword}@db.example.invalid:5432/app`);
    expect(out).not.toContain(FAKE.dbPassword);
    expect(out).toContain('postgres://appuser:[REDACTED]@db.example.invalid:5432/app');
  });

  it('redacts authorization headers, bearer credentials, assignments, and query strings', () => {
    const out = redactSecrets(
      [
        'Authorization: Bearer abcdefghijklmnop',
        'authorization=Basic ZmFrZTpmYWtl',
        'bearer zyxwvutsrqponmlk',
        `DATABASE_PASSWORD=${FAKE.dbPassword}`,
        'api_key: "quoted-fake-value"',
        'https://example.invalid/cb?access_token=fakequerytoken&x=1',
      ].join('\n'),
    );
    for (const v of [
      'abcdefghijklmnop',
      'ZmFrZTpmYWtl',
      'zyxwvutsrqponmlk',
      FAKE.dbPassword,
      'quoted-fake-value',
      'fakequerytoken',
    ]) {
      expect(out).not.toContain(v);
    }
    expect(out).toContain('x=1');
  });

  it('redacts private key blocks', () => {
    const block = [
      '-----BEGIN PRIVATE KEY-----',
      'ZmFrZWtleWJ5dGVz',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = redactSecrets(`before\n${block}\nafter`);
    expect(out).not.toContain('ZmFrZWtleWJ5dGVz');
    expect(out).toContain('after');
  });

  it('is idempotent and leaves ordinary log text alone', () => {
    const text = 'FAIL src/a.test.ts > works\nexpected 1 to be 2\nTURBO_TOKEN is set';
    const once = redactSecrets(text);
    expect(redactSecrets(once)).toBe(once);
    expect(once).toContain('expected 1 to be 2');
  });

  it('strips ANSI colors and GitHub timestamps', () => {
    const esc = String.fromCharCode(27);
    const out = cleanLog(`2026-12-19T22:00:00.1234567Z ${esc}[31mError${esc}[0m: boom`);
    expect(out).toBe('Error: boom');
  });
});

describe('log excerpt', () => {
  const log = `${Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;

  it('keeps only the tail lines and marks truncation', () => {
    const ex = excerptLog(log, { tailLines: 10 });
    expect(ex.total_lines).toBe(200);
    expect(ex.excerpt_lines).toBe(10);
    expect(ex.truncated).toBe(true);
    expect(ex.tail.startsWith('line 191')).toBe(true);
    expect(ex.tail.endsWith('line 200')).toBe(true);
  });

  it('does not mark truncation when the whole log fits', () => {
    const ex = excerptLog('a\nb\nc\n', { tailLines: 10 });
    expect(ex.truncated).toBe(false);
    expect(ex.tail).toBe('a\nb\nc');
  });

  it('caps characters and starts on a line boundary', () => {
    const ex = excerptLog(log, { tailLines: 200, maxChars: 200 });
    expect(ex.tail.length).toBeLessThanOrEqual(200);
    expect(ex.tail.startsWith('line ')).toBe(true);
    expect(ex.truncated).toBe(true);
  });

  it('collects the first error-looking lines as anchors', () => {
    const ex = excerptLog('ok\nsrc/x.ts(3,1): error TS2322: bad\nok\nAssertionError: nope');
    expect(ex.error_anchors.map((a) => a.line)).toEqual([2, 4]);
  });
});

describe('cause classification', () => {
  const cases: Array<[string, string, string, string]> = [
    [
      'lockfile',
      'Quality',
      'ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile',
      'failure',
    ],
    [
      'typecheck',
      'Typecheck',
      "src/a.ts(10,5): error TS2345: Argument of type 'string' is not assignable.",
      'failure',
    ],
    [
      'lint',
      'Quality',
      'scripts/a.ts:3:1 lint/style/noUnusedTemplateLiteral\nChecked 10 files. Found 1 error.',
      'failure',
    ],
    [
      'vitest',
      'Unit Tests',
      ' FAIL  src/lib/a.test.ts > adds\nAssertionError: expected 1 to be 2\n Test Files  1 failed (10)',
      'failure',
    ],
    [
      'playwright',
      'E2E Smoke',
      'Running 12 tests using 2 workers\n  1) [chromium] ' +
        String.fromCharCode(0x203a) +
        ' e2e/home.spec.ts:4:1\n    Error: expect(locator).toBeVisible() failed',
      'failure',
    ],
    [
      'migration',
      'Drizzle Migrations',
      'applying migrations\nerror: relation "users" already exists',
      'failure',
    ],
    ['build', 'Build', "Failed to compile.\nModule not found: Can't resolve ./missing", 'failure'],
    [
      'signature',
      'Commit signatures',
      'commit signature check failed: unsigned commit abc123',
      'failure',
    ],
    [
      'timeout',
      'Integration Tests',
      'The job has exceeded the maximum execution time of 15 minutes',
      'failure',
    ],
    ['infrastructure', 'Build', 'The runner has received a shutdown signal.', 'failure'],
    ['unknown', 'Mystery job', 'something odd happened', 'failure'],
  ];

  for (const [cause, name, log, conclusion] of cases) {
    it(`classifies ${cause}`, () => {
      expect(classifyJob({ name, conclusion, log }).primary_cause).toBe(cause);
    });
  }

  it('uses the timed_out conclusion when the log has no marker', () => {
    expect(
      classifyJob({ name: 'Slow', conclusion: 'timed_out', log: 'still running' }).primary_cause,
    ).toBe('timeout');
  });

  it('falls back to the job name when the log is missing', () => {
    expect(
      classifyJob({ name: 'Visual Regression (E2E)', conclusion: 'failure', log: '' })
        .primary_cause,
    ).toBe('playwright');
    expect(classifyJob({ name: 'Typecheck', conclusion: 'failure', log: '' }).primary_cause).toBe(
      'typecheck',
    );
  });

  it('uses a failed step name as evidence', () => {
    const c = classifyJob({
      name: 'Quality',
      conclusion: 'failure',
      steps: [
        { name: 'Install', conclusion: 'success' },
        { name: 'Biome lint', conclusion: 'failure' },
      ],
      log: '',
    });
    expect(c.primary_cause).toBe('lint');
  });

  it('prefers type errors over the generic unit test markers', () => {
    const c = classifyJob({
      name: 'Unit Tests',
      conclusion: 'failure',
      log: 'error TS2304: Cannot find name x\nvitest',
    });
    expect(c.primary_cause).toBe('typecheck');
    expect(c.other_matches).toContain('vitest');
  });

  it('is deterministic', () => {
    const j = { name: 'Build', conclusion: 'failure', log: 'Module not found' };
    expect(classifyJob(j)).toEqual(classifyJob(j));
  });

  it('gives every cause a proposed-fix checklist', () => {
    for (const [, name, log, conclusion] of cases) {
      expect(classifyJob({ name, conclusion, log }).proposed_fix_checklist.length).toBeGreaterThan(
        0,
      );
    }
  });
});

describe('packet', () => {
  const input = {
    run: {
      id: 42,
      repository: 'RevealUIStudio/revealui',
      name: 'CI',
      event: 'pull_request',
      head_branch: 'feat/example',
      head_sha: 'a'.repeat(40),
      conclusion: 'failure',
      html_url: 'https://example.invalid/run/42',
      pull_requests: [{ number: 7, base: 'test' }],
    },
    jobs: [
      job('Quality', 'ok'),
      {
        ...job('Typecheck', `src/a.ts(1,1): error TS1005 token ${FAKE.ghToken} dash${EM_DASH}here`),
        id: 2,
      },
      { ...job('Unit Tests', 'ok', 'success'), id: 3 },
      { ...job('Build', 'skipped', 'skipped'), id: 4 },
    ],
  };
  input.jobs[0] = { ...input.jobs[0], conclusion: 'success' };

  it('includes only failed jobs, with cause and checklist', () => {
    const p = buildPacket(input);
    expect(p.summary.jobs_total).toBe(4);
    expect(p.summary.failed_job_names).toEqual(['Typecheck']);
    expect(p.failed_jobs[0]?.likely_cause).toBe('typecheck');
    expect(p.read_only).toBe(true);
    expect(p.run.pull_requests).toEqual([{ number: 7, base: 'test' }]);
  });

  it('never leaks secrets or em dashes into JSON or Markdown', () => {
    const p = buildPacket(input);
    const json = renderJson(p);
    const md = renderMarkdown(p);
    for (const out of [json, md]) {
      expect(out).not.toContain(FAKE.ghToken);
      expect(out).not.toContain(EM_DASH);
    }
    expect(md).toContain('dash-here');
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('states the no-push and no-merge guardrails', () => {
    const md = renderMarkdown(buildPacket(input));
    expect(md).toContain('named push OK');
    expect(md).toContain('No merge action');
    expect(md).toContain('push only after a named push OK');
  });

  it('uses a longer fence when the log contains backticks', () => {
    const tick = String.fromCharCode(96);
    const p = buildPacket({
      run: {},
      jobs: [job('Unit Tests', `FAIL x\n${tick.repeat(3)}\nAssertionError`)],
    });
    expect(renderMarkdown(p)).toContain(`\n${tick.repeat(4)}text\n`);
  });

  it('reports when no job failed', () => {
    const md = renderMarkdown(buildPacket({ run: {}, jobs: [job('Quality', '', 'success')] }));
    expect(md).toContain('No failed jobs found');
  });

  it('redacts secrets that appear in job or branch names', () => {
    const p = buildPacket({
      run: { head_branch: `x-${FAKE.stripe}` },
      jobs: [job(`job ${FAKE.ghToken}`, 'boom error')],
    });
    const json = renderJson(p);
    expect(json).not.toContain(FAKE.stripe);
    expect(json).not.toContain(FAKE.ghToken);
  });
});

describe('strictly read-only', () => {
  it('imports no process, network client other than fetch, or git library', () => {
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['node:fs', 'node:path', 'node:url']);
    expect(source).not.toMatch(/child_process|execSync|spawnSync|simple-git|octokit/);
  });

  it('contains no write-capable git, gh, comment, or merge command strings', () => {
    expect(source).not.toMatch(
      /git\s+push|gh\s+pr\s+(comment|merge|review)|\/comments|\/merges|rerun/,
    );
    const methods = [...source.matchAll(/method:\s*'([A-Z]+)'/g)].map((m) => m[1]);
    expect(new Set(methods)).toEqual(new Set(['GET']));
  });

  it('refuses any HTTP method other than GET before sending', async () => {
    const fetchImpl = vi.fn();
    await expect(
      readOnlyGet('https://api.github.com/x', {
        method: 'POST',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow('READ_ONLY_VIOLATION');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads a run with GET requests only and fetches logs only for failed jobs', async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method });
      const u = String(url);
      if (u.endsWith('/actions/runs/42')) {
        return new Response(
          JSON.stringify({
            id: 42,
            name: 'CI',
            event: 'pull_request',
            head_branch: 'feat/x',
            head_sha: 'b'.repeat(40),
            conclusion: 'failure',
            html_url: 'https://example.invalid/run/42',
            pull_requests: [{ number: 9, base: { ref: 'test' } }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/actions/runs/42/jobs')) {
        return new Response(
          JSON.stringify({
            jobs: [
              { id: 1, name: 'Quality', conclusion: 'success', steps: [] },
              {
                id: 2,
                name: 'Typecheck',
                conclusion: 'failure',
                steps: [{ name: 'tsc', conclusion: 'failure' }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/actions/jobs/2/logs')) {
        return new Response('src/a.ts(1,1): error TS2304: Cannot find name x', { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const input = await fetchRunInput({
      repo: 'RevealUIStudio/revealui',
      runId: '42',
      token: 'fake',
      fetchImpl,
    });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/actions/jobs/1/logs'))).toBe(false);
    const p = buildPacket(input);
    expect(p.summary.failed_job_names).toEqual(['Typecheck']);
    expect(p.failed_jobs[0]?.likely_cause).toBe('typecheck');
    expect(p.failed_jobs[0]?.failed_steps).toEqual(['tsc']);
    expect(p.run.pull_requests).toEqual([{ number: 9, base: 'test' }]);
  });

  it('rejects a run id or repo that is not a plain identifier', async () => {
    await expect(
      fetchRunInput({ repo: 'RevealUIStudio/revealui', runId: '1/../../x' }),
    ).rejects.toThrow('BAD_INPUT');
    await expect(fetchRunInput({ repo: 'bad repo', runId: '1' })).rejects.toThrow('BAD_INPUT');
  });

  it('writes only the two packet files into the output directory', async () => {
    const dir = tmp();
    const inputPath = path.join(dir, 'in.json');
    writeFileSync(inputPath, JSON.stringify({ run: {}, jobs: [job('Build', 'Module not found')] }));
    const outDir = path.join(dir, 'packet');
    const errs: string[] = [];
    const code = await main(['--input', inputPath, '--out-dir', outDir], {
      stderr: (s) => errs.push(s),
    });
    expect(code).toBe(0);
    expect(readdirSync(outDir).sort()).toEqual([JSON_FILE, MARKDOWN_FILE].sort());
    expect(readdirSync(dir).sort()).toEqual(['in.json', 'packet']);
    expect(
      JSON.parse(readFileSync(path.join(outDir, JSON_FILE), 'utf8')).failed_jobs[0].likely_cause,
    ).toBe('build');
  });

  it('runs as a CLI and prints the Markdown packet to stdout', () => {
    const dir = tmp();
    const inputPath = path.join(dir, 'in.json');
    writeFileSync(
      inputPath,
      JSON.stringify({ run: { id: 5 }, jobs: [job('Unit Tests', 'AssertionError: x')] }),
    );
    const res = spawnSync(process.execPath, [script, '--input', inputPath, '--stdout'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('# CI failure packet (read-only)');
    expect(res.stdout).toContain(`${String.fromCharCode(96)}vitest${String.fromCharCode(96)}`);
  });

  it('fails closed on bad arguments', async () => {
    const errs: string[] = [];
    expect(
      await main(['--input', 'a', '--run', '1', '--stdout'], { stderr: (s) => errs.push(s) }),
    ).toBe(2);
    expect(await main(['--stdout'], { stderr: (s) => errs.push(s) })).toBe(2);
    expect(await main(['--frobnicate'], { stderr: (s) => errs.push(s) })).toBe(2);
    expect(errs.join('')).toContain('PACKET_ERROR');
  });
});

describe('workflow least privilege', () => {
  const workflow = readFileSync(
    path.resolve(here, '../../../.github/workflows/ci-failure-packet.yml'),
    'utf8',
  );

  it('grants only contents: read and actions: read', () => {
    const block = workflow.split('\npermissions:\n')[1]?.split('\n\n')[0] ?? '';
    const grants = block
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    expect(grants.sort()).toEqual(['actions: read', 'contents: read']);
    expect(workflow).not.toMatch(/:\s*write\b/);
    expect(workflow).not.toContain('pull_request_target');
  });

  it('does not persist checkout credentials and never pushes, comments, or merges', () => {
    expect(workflow).toContain('persist-credentials: false');
    expect(workflow).not.toMatch(
      /git\s+push|gh\s+pr\s+(comment|merge|review|edit)|gh\s+api\s+(-X|--method)\s+(POST|PATCH|PUT|DELETE)/,
    );
  });

  it('pins every third-party action to a 40 character commit SHA', () => {
    const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] ?? '');
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });
});
