import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  classifyChangedFiles,
  EM_DASH,
  extractCommandOutput,
  mdCell,
  packArtifact,
  REDACTED,
  redactSecrets,
  stripEmDash,
  VERIFICATION_COMMANDS,
} from '../pr-verification-artifact.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const script = path.join(repoRoot, 'scripts/ci/pr-verification-artifact.mjs');

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'pr-verify-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function walkText(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    if (statSync(full).isDirectory()) out.push(...walkText(full));
    else if (/\.(md|json|txt)$/.test(name)) out.push(readFileSync(full, 'utf8'));
  }
  return out;
}

// Fabricated, non-functional values used only to prove redaction.
const FAKE = {
  gh: 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5',
  pat: 'github_pat_' + '11ABCDEFG0abcdefghijkl_MNOPQRSTUVWXYZ0123456789',
  stripe: 'sk_' + 'test_' + '51FakeFakeFakeFakeFake01',
  dbUrl: 'postgresql://appuser:' + 'fake-db-pass-123' + '@db.example.invalid:5432/app',
  bearer: 'Bearer ' + 'abcDEF123456789abcDEF',
  kv: 'SESSION_SECRET=' + 'fake-session-secret-value',
};

function ts(n: number): string {
  return `2026-12-19T23:00:${String(n).padStart(2, '0')}.0000000Z `;
}

function jobLog(command: string, output: string[]): string {
  return [
    `${ts(1)}##[group]Run ${command}`,
    ts(2) + command,
    `${ts(3)}shell: /usr/bin/bash -e {0}`,
    `${ts(4)}##[endgroup]`,
    ...output.map((l, i) => ts(5 + i) + l),
    `${ts(40)}Post job cleanup.`,
  ].join('\n');
}

describe('classifyChangedFiles', () => {
  it('marks admin, marketing and tsx changes as UI', () => {
    expect(classifyChangedFiles(['apps/admin/src/app/page.tsx']).kind).toBe('ui');
    expect(classifyChangedFiles(['apps/marketing/app/page.tsx']).kind).toBe('ui');
    expect(classifyChangedFiles(['packages/db/src/x.tsx']).kind).toBe('ui');
    expect(classifyChangedFiles(['e2e/smoke.e2e.ts']).uiBehavior).toBe(true);
  });

  it('marks server and package code as behavior', () => {
    const c = classifyChangedFiles(['apps/server/src/index.ts', 'packages/db/src/client.ts']);
    expect(c.kind).toBe('behavior');
    expect(c.uiBehavior).toBe(true);
  });

  it('marks docs and markdown only changes as other', () => {
    const c = classifyChangedFiles(['README.md', 'docs/guide.mdx', 'apps/docs/content/a.md']);
    expect(c.kind).toBe('other');
    expect(c.uiBehavior).toBe(false);
  });

  it('marks workflow and config only changes as other', () => {
    expect(classifyChangedFiles(['.github/workflows/ci.yml']).kind).toBe('other');
  });
});

describe('redactSecrets', () => {
  it('redacts token, key, URL credential, bearer and key=value secrets', () => {
    const input = [
      `token ${FAKE.gh}`,
      `pat ${FAKE.pat}`,
      `stripe ${FAKE.stripe}`,
      `db ${FAKE.dbUrl}`,
      `auth ${FAKE.bearer}`,
      FAKE.kv,
      'password: "fake password"',
    ].join('\n');
    const { text, count } = redactSecrets(input);
    expect(count).toBeGreaterThanOrEqual(7);
    for (const leak of [
      FAKE.gh,
      FAKE.pat,
      FAKE.stripe,
      'fake-db-pass-123',
      'abcDEF123456789abcDEF',
      'fake-session-secret-value',
      'fake password',
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(text).toContain(REDACTED);
    expect(text).toContain(`appuser:${REDACTED}@db.example.invalid`);
  });

  it('redacts PEM private key blocks', () => {
    const pem = ['-----BEGIN PRIVATE KEY-----', 'ZmFrZQ==', '-----END PRIVATE KEY-----'].join('\n');
    const { text } = redactSecrets(`before\n${pem}\nafter`);
    expect(text).not.toContain('ZmFrZQ==');
    expect(text).toContain('before');
    expect(text).toContain('after');
  });

  it('leaves ordinary output and boolean flags alone', () => {
    const input = 'Tests  120 passed (120)\nSKIP_ENV_VALIDATION=true\nPORT=3000';
    const { text, count } = redactSecrets(input);
    expect(count).toBe(0);
    expect(text).toBe(input);
  });

  it('is idempotent', () => {
    const once = redactSecrets(`${FAKE.kv}\n${FAKE.dbUrl}`).text;
    expect(redactSecrets(once).count).toBe(0);
  });
});

describe('stripEmDash', () => {
  it('replaces every em dash', () => {
    const s = `a${EM_DASH}b${EM_DASH}c`;
    expect(stripEmDash(s)).toBe('a - b - c');
    expect(stripEmDash(s)).not.toContain(EM_DASH);
  });
});

describe('mdCell', () => {
  it('escapes pipes', () => {
    expect(mdCell('a|b')).toBe('a\\|b');
  });

  it('escapes backslashes', () => {
    expect(mdCell('a\\b')).toBe('a\\\\b');
    expect(mdCell('trailing\\')).toBe('trailing\\\\');
  });

  it('escapes a backslash before a pipe so the pipe stays escaped', () => {
    // Input backslash + pipe: the backslash is doubled, then the pipe is escaped.
    expect(mdCell('\\|')).toBe('\\\\\\|');
    // Input two backslashes + pipe.
    expect(mdCell('\\\\|')).toBe('\\\\\\\\\\|');
    expect(mdCell('p|q\\|r')).toBe('p\\|q\\\\\\|r');
  });

  it('keeps table rows on one line', () => {
    expect(mdCell('a\r\nb|c')).toBe('a b\\|c');
  });

  it('escapes backslashes and pipes in SUMMARY.md table cells', () => {
    const root = tmp();
    const demo = path.join(root, 'demo');
    mkdirSync(demo, { recursive: true });
    writeFileSync(
      path.join(demo, 'captures.json'),
      JSON.stringify({
        captures: [
          { id: 'a\\|b', app: 'marketing', path: '/x|y', status: 200, ok: true, screenshot: '' },
        ],
      }),
    );
    const out = path.join(root, 'out');
    packArtifact({ out, demoDir: demo, env: { PR_NUMBER: '9' } });
    const summary = readFileSync(path.join(out, 'SUMMARY.md'), 'utf8');
    expect(summary).toContain('| a\\\\\\|b | /x\\|y | 200 | yes |  |');
  });
});

describe('extractCommandOutput', () => {
  it('extracts the output after the echoed command until the next step', () => {
    const log = jobLog('pnpm lint', ['Checked 120 files.', 'Found 0 issues.']);
    const r = extractCommandOutput(log, 'pnpm lint');
    expect(r.found).toBe(true);
    expect(r.excerpt).toContain('Checked 120 files.');
    expect(r.excerpt).toContain('Found 0 issues.');
    expect(r.excerpt).not.toContain('shell:');
    expect(r.excerpt).not.toContain('Post job cleanup.');
  });

  it('reports not found when the command did not run', () => {
    expect(extractCommandOutput(jobLog('pnpm lint', ['ok']), 'pnpm test').found).toBe(false);
  });

  it('strips ANSI color codes', () => {
    const esc = String.fromCharCode(27);
    const log = jobLog('pnpm test', [`${esc}[32mPASS${esc}[39m suite`]);
    expect(extractCommandOutput(log, 'pnpm test').excerpt).toBe('PASS suite');
  });
});

describe('packArtifact', () => {
  function fixture() {
    const root = tmp();
    const demo = path.join(root, 'demo');
    const e2e = path.join(root, 'e2e');
    const logs = path.join(root, 'logs');
    mkdirSync(path.join(demo, 'screenshots'), { recursive: true });
    mkdirSync(path.join(demo, 'test-results', 'demo-marketing'), { recursive: true });
    mkdirSync(path.join(e2e, 'e2e-partial-smoke', 'playwright-report'), { recursive: true });
    mkdirSync(path.join(e2e, 'e2e-partial-smoke', 'test-results', 'smoke-failed'), {
      recursive: true,
    });
    mkdirSync(logs, { recursive: true });
    writeFileSync(path.join(demo, 'screenshots', 'marketing-home.png'), 'png-bytes');
    writeFileSync(path.join(demo, 'test-results', 'demo-marketing', 'video.webm'), 'webm-bytes');
    writeFileSync(path.join(demo, 'test-results', 'demo-marketing', 'trace.zip'), 'zip-bytes');
    writeFileSync(
      path.join(demo, 'captures.json'),
      JSON.stringify({
        schema: 'revealui.pr-verification-captures.v1',
        captures: [
          {
            id: 'marketing-home',
            app: 'marketing',
            path: '/',
            status: 200,
            ok: true,
            screenshot: 'screenshots/marketing-home.png',
            video: 'test-results/demo-marketing/video.webm',
          },
        ],
      }),
    );
    writeFileSync(
      path.join(demo, 'demo-results.json'),
      JSON.stringify({ stats: { expected: 3, unexpected: 0, flaky: 0, skipped: 0 } }),
    );
    writeFileSync(
      path.join(e2e, 'e2e-partial-smoke', 'playwright-report', 'results.json'),
      JSON.stringify({ stats: { expected: 20, unexpected: 1, flaky: 0, skipped: 2 } }),
    );
    writeFileSync(
      path.join(e2e, 'e2e-partial-smoke', 'test-results', 'smoke-failed', 'test-failed-1.png'),
      'png',
    );
    writeFileSync(path.join(root, 'changed.txt'), 'apps/admin/src/app/page.tsx\nREADME.md\n');
    writeFileSync(
      path.join(root, 'jobs.json'),
      JSON.stringify({
        jobs: [
          { id: 11, name: 'Quality', conclusion: 'success', status: 'completed' },
          { id: 12, name: 'Unit Tests (suite)', conclusion: 'failure', status: 'completed' },
          { id: 13, name: 'E2E Smoke (suite)', conclusion: 'success', status: 'completed' },
        ],
      }),
    );
    writeFileSync(
      path.join(logs, '11.log'),
      jobLog('pnpm lint', ['Checked 10 files', `leak ${FAKE.gh}`, `dash${EM_DASH}here`]),
    );
    writeFileSync(path.join(logs, '12.log'), jobLog('pnpm test', ['Tests  1 failed', FAKE.kv]));
    writeFileSync(
      path.join(logs, '13.log'),
      jobLog('pnpm exec playwright test --project=chromium e2e/smoke.e2e.ts', ['20 passed']),
    );
    return { root, demo, e2e, logs, out: path.join(root, 'out') };
  }

  it('writes a manifest and summary with media, commands and results', () => {
    const f = fixture();
    const r = packArtifact({
      out: f.out,
      changedFiles: path.join(f.root, 'changed.txt'),
      demoDir: f.demo,
      e2eDir: f.e2e,
      jobs: path.join(f.root, 'jobs.json'),
      logsDir: f.logs,
      env: {
        PR_NUMBER: '42',
        HEAD_SHA: 'abc123',
        BASE_REF: 'test',
        HEAD_REF: 'feat/example',
        DEMO_OUTCOME: 'success',
      },
    });
    expect(r.problems).toEqual([]);
    const manifest = JSON.parse(readFileSync(path.join(f.out, 'manifest.json'), 'utf8'));
    expect(manifest.schema).toBe('revealui.pr-verification-artifact.v1');
    expect(manifest.advisory).toBe(true);
    expect(manifest.readOnly).toBe(true);
    expect(manifest.pullRequest).toMatchObject({ number: 42, headSha: 'abc123', baseRef: 'test' });
    expect(manifest.classification.kind).toBe('ui');
    expect(manifest.successDemo.outcome).toBe('success');
    expect(manifest.successDemo.capturedFiles).toBe(3);
    expect(manifest.successDemo.captures[0]).toMatchObject({ id: 'marketing-home', ok: true });

    const lint = manifest.commands.find((c: { id: string }) => c.id === 'quality-lint');
    expect(lint).toMatchObject({ jobResult: 'success', outputCaptured: true });
    const unit = manifest.commands.find((c: { id: string }) => c.id === 'unit');
    expect(unit).toMatchObject({ jobResult: 'failure', outputCaptured: true });
    const typecheck = manifest.commands.find((c: { id: string }) => c.id === 'typecheck-all');
    expect(typecheck).toMatchObject({ jobResult: 'not-run', outputCaptured: false });

    expect(manifest.e2eReports).toHaveLength(1);
    expect(manifest.e2eReports[0]).toMatchObject({ expected: 20, unexpected: 1, skipped: 2 });

    const included = manifest.media.filter((m: { included: boolean }) => m.included);
    expect(included).toHaveLength(4);
    expect(
      readFileSync(path.join(f.out, 'media/success-demo/screenshots/marketing-home.png'), 'utf8'),
    ).toBe('png-bytes');

    const summary = readFileSync(path.join(f.out, 'SUMMARY.md'), 'utf8');
    expect(summary).toContain('# PR verification artifact: PR #42');
    expect(summary).toContain('never used for auto-merge');
    expect(summary).toContain('pnpm lint');
    expect(summary).toContain('marketing-home');
  });

  it('redacts secret-like values and removes em dashes from every text file', () => {
    const f = fixture();
    packArtifact({
      out: f.out,
      changedFiles: path.join(f.root, 'changed.txt'),
      demoDir: f.demo,
      e2eDir: f.e2e,
      jobs: path.join(f.root, 'jobs.json'),
      logsDir: f.logs,
      env: { PR_NUMBER: '7', HEAD_REF: `feat/x${EM_DASH}y` },
    });
    const texts = walkText(f.out);
    expect(texts.length).toBeGreaterThan(3);
    for (const t of texts) {
      expect(t).not.toContain(EM_DASH);
      expect(t).not.toContain(FAKE.gh);
      expect(t).not.toContain('fake-session-secret-value');
    }
    const lintOut = readFileSync(path.join(f.out, 'commands/quality-lint.txt'), 'utf8');
    expect(lintOut).toContain(REDACTED);
    expect(lintOut.startsWith('$ pnpm lint\n')).toBe(true);
  });

  it('is deterministic for the same inputs', () => {
    const f = fixture();
    const args = {
      changedFiles: path.join(f.root, 'changed.txt'),
      demoDir: f.demo,
      e2eDir: f.e2e,
      jobs: path.join(f.root, 'jobs.json'),
      logsDir: f.logs,
      env: { PR_NUMBER: '1' },
    };
    const a = path.join(f.root, 'a');
    const b = path.join(f.root, 'b');
    packArtifact({ ...args, out: a });
    packArtifact({ ...args, out: b });
    expect(readFileSync(path.join(a, 'manifest.json'), 'utf8')).toBe(
      readFileSync(path.join(b, 'manifest.json'), 'utf8'),
    );
    expect(readFileSync(path.join(a, 'SUMMARY.md'), 'utf8')).toBe(
      readFileSync(path.join(b, 'SUMMARY.md'), 'utf8'),
    );
  });

  it('still writes a summary when no evidence exists', () => {
    const root = tmp();
    const out = path.join(root, 'out');
    const r = packArtifact({ out, env: {} });
    expect(r.problems).toEqual([]);
    const summary = readFileSync(path.join(out, 'SUMMARY.md'), 'utf8');
    expect(summary).toContain('No screenshots, videos or traces were available');
    expect(summary).toContain('not captured');
  });
});

describe('CLI', () => {
  it('classifies changed files', () => {
    const root = tmp();
    writeFileSync(path.join(root, 'f.txt'), 'apps/server/src/a.ts\n');
    const r = spawnSync(
      process.execPath,
      [script, 'classify', '--changed-files', path.join(root, 'f.txt')],
      {
        encoding: 'utf8',
      },
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ui_behavior=true');
    expect(r.stdout).toContain('kind=behavior');
  });

  it('packs through the command line', () => {
    const root = tmp();
    const out = path.join(root, 'out');
    const r = spawnSync(process.execPath, [script, 'pack', '--out', out], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PR_VERIFICATION_ARTIFACT_WRITTEN');
    expect(readFileSync(path.join(out, 'SUMMARY.md'), 'utf8')).toContain('Advisory evidence only');
  });
});

describe('lockstep with ci.yml and the capture files', () => {
  const ci = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');

  it('lists only commands and job names that ci.yml uses', () => {
    for (const entry of VERIFICATION_COMMANDS) {
      expect(ci, entry.command).toContain(entry.command);
      expect(ci, entry.job).toContain(`name: ${entry.job}`);
    }
  });

  it('adds an advisory verification job with read-only permissions', () => {
    const start = ci.indexOf('\n  pr-verification-artifact:\n');
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
    const job = next === -1 ? rest : rest.slice(0, next);
    expect(job).toContain('contents: read');
    expect(job).toContain('actions: read');
    expect(job).not.toMatch(/:\s*write\b/);
    expect(job).toContain('continue-on-error: true');
    expect(job).toContain('scripts/ci/pr-verification-artifact.mjs');
    expect(job).not.toContain('pull_request_target');
  });

  it('downloads job logs with terminal escape sequences allowed', () => {
    // gh refuses to print job logs that contain ANSI escapes unless this flag is set,
    // which left every commands/*.txt output uncaptured.
    const repoExpr = '$' + '{REPO}';
    const jobExpr = '$' + '{job_id}';
    const logCall = `gh api --allow-escape-sequences "repos/${repoExpr}/actions/jobs/${jobExpr}/logs"`;
    expect(ci).toContain(logCall);
  });

  it('captures the success demo without failing the smoke job', () => {
    expect(ci).toContain('--config=playwright.pr-verification.config.ts');
    const idx = ci.indexOf('--config=playwright.pr-verification.config.ts');
    const around = ci.slice(Math.max(0, idx - 900), idx + 200);
    expect(around).toContain('continue-on-error: true');
  });

  it('keeps failure-only media in the default Playwright config', () => {
    const cfg = readFileSync(path.join(repoRoot, 'playwright.config.ts'), 'utf8');
    expect(cfg).toContain("video: 'retain-on-failure'");
    expect(cfg).toContain("screenshot: 'only-on-failure'");
    const demo = readFileSync(path.join(repoRoot, 'playwright.pr-verification.config.ts'), 'utf8');
    expect(demo).toContain("video: 'on'");
  });

  it('runs this test file in the Quality job', () => {
    expect(ci).toContain('scripts/ci/__tests__/pr-verification-artifact.test.ts');
  });

  it('has no em dash in the new files', () => {
    for (const rel of [
      'scripts/ci/pr-verification-artifact.mjs',
      'scripts/ci/__tests__/pr-verification-artifact.test.ts',
      'playwright.pr-verification.config.ts',
      'e2e/pr-verification-demo.capture.ts',
    ]) {
      expect(readFileSync(path.join(repoRoot, rel), 'utf8'), rel).not.toContain(EM_DASH);
    }
  });
});
