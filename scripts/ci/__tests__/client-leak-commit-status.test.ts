import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseArgs,
  run,
  STATUS_DESCRIPTION_MAX,
  statusDescription,
  statusStateFor,
} from '../publish-check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');

const NAME = 'Client / prospect name leak scan';
const HEAD = 'a'.repeat(40);
const RUN_URL = 'https://github.com/o/r/actions/runs/77';
const env = {
  GH_TOKEN: 'job-token',
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_RUN_ID: '77',
  GITHUB_SERVER_URL: 'https://github.com',
};

type Call = { method: string; url: string; body: Record<string, unknown> };

/** Record every request and echo the posted status back, as the statuses API does. */
function stubStatuses(respond?: (body: Record<string, unknown>) => Record<string, unknown>) {
  const calls: Call[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    const body = init.body === undefined ? {} : JSON.parse(init.body);
    calls.push({ method: init.method, url, body });
    const reply = respond ? respond(body) : { ...body, id: 5 };
    return { ok: true, status: 201, json: async () => reply };
  });
  return calls;
}

const dirs: string[] = [];
function summaryFile(text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'leak-status-'));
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

describe('commit status mode arguments', () => {
  it('accepts --publish status only for the leak scan', () => {
    expect(parseArgs(['open', '--name', NAME, '--sha', HEAD, '--publish', 'status']).publish).toBe(
      'status',
    );
    expect(() =>
      parseArgs(['open', '--name', 'Security review gate', '--sha', HEAD, '--publish', 'status']),
    ).toThrow();
    expect(() =>
      parseArgs(['open', '--name', 'Trusted gate judge', '--sha', HEAD, '--publish', 'status']),
    ).toThrow();
    expect(() =>
      parseArgs(['open', '--name', NAME, '--sha', HEAD, '--publish', 'check']),
    ).toThrow();
    expect(parseArgs(['open', '--name', 'Security review gate', '--sha', HEAD]).publish).toBe(
      undefined,
    );
  });
});

describe('commit status state mapping', () => {
  it('maps success and skipped to success, failure to failure, anything else to error', () => {
    expect(statusStateFor('success')).toBe('success');
    expect(statusStateFor('skipped')).toBe('success');
    expect(statusStateFor('failure')).toBe('failure');
    for (const other of ['cancelled', 'timed_out', '', 'neutral']) {
      expect(statusStateFor(other)).toBe('error');
    }
  });
});

describe('commit status description', () => {
  it('keeps a short description and flattens whitespace to one line', () => {
    expect(statusDescription('No names found.\n')).toBe('No names found.');
    expect(statusDescription('a\n\n  b\tc')).toBe('a b c');
  });

  it('cuts a long description to 140 characters ending with ...', () => {
    expect(STATUS_DESCRIPTION_MAX).toBe(140);
    const exact = 'x'.repeat(140);
    expect(statusDescription(exact)).toBe(exact);
    const long = 'y'.repeat(141);
    const cut = statusDescription(long);
    expect(cut.length).toBe(140);
    expect(cut.endsWith('...')).toBe(true);
    const words = `${'word '.repeat(60)}end`;
    const cutWords = statusDescription(words);
    expect(cutWords.length).toBeLessThanOrEqual(140);
    expect(cutWords.endsWith('...')).toBe(true);
    expect(cutWords.includes('  ')).toBe(false);
  });
});

describe('commit status publishing', () => {
  it('open posts pending with the exact context and the run URL', async () => {
    const calls = stubStatuses();
    const result = await run(['open', '--name', NAME, '--sha', HEAD, '--publish', 'status'], env);
    expect(result).toEqual({ mode: 'open', id: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/o/r/statuses/${HEAD}`);
    expect(calls[0]?.body).toEqual({
      state: 'pending',
      target_url: RUN_URL,
      description: 'Scan in progress.',
      context: NAME,
    });
  });

  it('close posts success only for an exact success outcome', async () => {
    const calls = stubStatuses();
    const file = summaryFile('No client or prospect names found in the pull request head.\n');
    const result = await run(
      [
        'close',
        '--name',
        NAME,
        '--sha',
        HEAD,
        '--outcome',
        'success',
        '--summary-file',
        file,
        '--publish',
        'status',
      ],
      env,
    );
    expect(result.conclusion).toBe('success');
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/o/r/statuses/${HEAD}`);
    expect(calls[0]?.body).toEqual({
      state: 'success',
      target_url: RUN_URL,
      description: 'No client or prospect names found in the pull request head.',
      context: NAME,
    });
  });

  it.each([
    'failure',
    'skipped',
    'cancelled',
    '',
  ])('close posts failure for outcome %j', async (outcome) => {
    const calls = stubStatuses();
    const result = await run(
      ['close', '--name', NAME, '--sha', HEAD, '--outcome', outcome, '--publish', 'status'],
      env,
    );
    expect(result.conclusion).toBe('failure');
    expect(calls[0]?.body.state).toBe('failure');
    expect(calls[0]?.body.context).toBe(NAME);
  });

  it('close truncates a long summary to 140 characters', async () => {
    const calls = stubStatuses();
    const file = summaryFile(`${'The pull request head contains a protected name. '.repeat(6)}\n`);
    await run(
      [
        'close',
        '--name',
        NAME,
        '--sha',
        HEAD,
        '--outcome',
        'failure',
        '--summary-file',
        file,
        '--publish',
        'status',
      ],
      env,
    );
    const description = String(calls[0]?.body.description);
    expect(description.length).toBe(140);
    expect(description.endsWith('...')).toBe(true);
  });

  it('ignores --id and never calls the check-runs API', async () => {
    const calls = stubStatuses();
    await run(
      [
        'close',
        '--name',
        NAME,
        '--sha',
        HEAD,
        '--outcome',
        'success',
        '--id',
        '9',
        '--publish',
        'status',
      ],
      env,
    );
    expect(calls.map((c) => c.url)).toEqual([`https://api.github.com/repos/o/r/statuses/${HEAD}`]);
  });

  it('fails when the API echoes a different context or state', async () => {
    stubStatuses((body) => ({ ...body, context: 'something else' }));
    await expect(
      run(['open', '--name', NAME, '--sha', HEAD, '--publish', 'status'], env),
    ).rejects.toThrow();
  });

  it('refuses status mode on the App leg', async () => {
    const calls = stubStatuses();
    await expect(
      run(['open', '--name', NAME, '--sha', HEAD, '--publish', 'status'], {
        ...env,
        EXPECT_APP_ID: '123',
      }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('without --publish status the check run behavior is unchanged', async () => {
    const calls = stubStatuses((body) => ({ ...body, id: 42 }));
    await run(['open', '--name', NAME, '--sha', HEAD], { ...env });
    expect(calls[0]?.url).toBe('https://api.github.com/repos/o/r/check-runs');
    await run(['open', '--name', 'Security review gate', '--sha', HEAD], { ...env });
    expect(calls[1]?.url).toBe('https://api.github.com/repos/o/r/check-runs');
    await run(['open', '--name', 'Trusted gate judge', '--sha', HEAD], { ...env });
    expect(calls[2]?.url).toBe('https://api.github.com/repos/o/r/check-runs');
  });
});

describe('leak scan publisher workflow posts commit statuses', () => {
  const publisher = read('.github/workflows/check-client-leaks-publisher.yml');

  it('uses statuses: write and never checks: write', () => {
    expect(publisher).toContain('\npermissions:\n  contents: read\n');
    expect(publisher).toContain('  statuses: write\n');
    expect(publisher.includes('checks: write')).toBe(false);
    expect(publisher.match(/: write/g)?.length).toBe(1);
  });

  it('opens pending before resolving and always sets the final status after a successful open', () => {
    const open = `publish-check.mjs open --name "${NAME}" --sha "$HEAD_SHA" --publish status`;
    expect(publisher).toContain(open);
    expect(publisher.indexOf(open)).toBeLessThan(
      publisher.indexOf('node scripts/ci/resolve-relay-pr.mjs'),
    );
    const close = publisher.slice(publisher.indexOf('- name: Set final status'));
    expect(close).toContain("if: always() && steps.open.conclusion == 'success'");
    expect(close).toContain(`publish-check.mjs close --name "${NAME}"`);
    expect(close).toContain('--publish status');
    expect(publisher.includes('check_id')).toBe(false);
    expect(publisher.split('--publish status').length - 1).toBe(2);
  });

  it('other gate publishers keep posting check runs', () => {
    for (const file of [
      '.github/workflows/security-review-gate.yml',
      '.github/workflows/trusted-gate-judge.yml',
    ]) {
      const text = read(file);
      expect(text.includes('--publish status')).toBe(false);
      expect(text).toContain('checks: write');
    }
  });
});
