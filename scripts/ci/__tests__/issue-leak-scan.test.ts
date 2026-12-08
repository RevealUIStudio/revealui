import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildMeta, prepareMeta, selectActorItems } from '../issue-leak-event.mjs';
import {
  dispatchBody,
  evaluateScan,
  isTrustedAssociation,
  maskCommands,
  parsePatternLines,
  signalOutsider,
} from '../issue-leak-scan.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const scanScript = path.join(repoRoot, 'scripts/ci/issue-leak-scan.mjs');
const eventScript = path.join(repoRoot, 'scripts/ci/issue-leak-event.mjs');
const read = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8');

const PATTERN = 'fixture|EXAMPLE_NAME_ALPHA|placeholder';
const HIT = 'please see EXAMPLE_NAME_ALPHA today';
const MISS = 'please see a placeholder today';
const HEAD = 'a'.repeat(40);

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'leak-scan-'));
}

function publicBody(stdout: string): string {
  return stdout
    .split('\n')
    .filter((line) => !line.startsWith('::add-mask::'))
    .join('\n');
}

function writeMeta(
  dir: string,
  input: { association: string; text: string; field?: string; number?: string },
): void {
  const meta = {
    association: input.association,
    number: input.number ?? '12',
    url: 'https://github.com/example/public/issues/12',
    actor: 'octocat',
    eventName: 'issues',
    repo: 'example/public',
    parts: [{ field: input.field ?? 'body', text: input.text }],
  };
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
}

function runScan(
  dir: string,
  env: Record<string, string>,
): { status: number | null; stdout: string; stderr: string; output: string } {
  const outputFile = path.join(dir, 'github-output.txt');
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [scanScript], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      LEAK_SCAN_DIR: dir,
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: 'example/public',
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: readFileSync(outputFile, 'utf8'),
  };
}

describe('pattern list parsing', () => {
  it('reads tag, literal, and reason lines and a bare literal', () => {
    expect(
      parsePatternLines(`fixture|EXAMPLE_NAME_ALPHA|placeholder\nEXAMPLE_NAME_BETA\n`),
    ).toEqual([
      { tag: 'fixture', literal: 'EXAMPLE_NAME_ALPHA', reason: 'placeholder' },
      { tag: '', literal: 'EXAMPLE_NAME_BETA', reason: '' },
    ]);
    expect(parsePatternLines('   \n')).toEqual([]);
  });

  it('masks every literal without depending on a match', () => {
    const masks = maskCommands(PATTERN);
    expect(masks.some((line) => line.startsWith('::add-mask::'))).toBe(true);
    expect(masks.join('\n').includes('EXAMPLE_NAME_ALPHA')).toBe(true);
  });
});

describe('outsider public parity', () => {
  const associations = ['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', ''];

  it.each(associations)('keeps logs, outputs, and exit code identical for %s', (association) => {
    const hitDir = tempDir();
    const missDir = tempDir();
    writeMeta(hitDir, { association, text: HIT });
    writeMeta(missDir, { association, text: MISS });
    const shared = {
      CLIENT_LEAK_PATTERNS: PATTERN,
      LEAK_SCAN_PRIVATE_REPORT_TOKEN: 'test-token',
      LEAK_SCAN_PRIVATE_REPO: 'example/private-ops',
    };
    const hitSink = path.join(hitDir, 'private.json');
    const missSink = path.join(missDir, 'private.json');
    const hit = runScan(hitDir, { ...shared, LEAK_SCAN_PRIVATE_SINK: hitSink });
    const miss = runScan(missDir, { ...shared, LEAK_SCAN_PRIVATE_SINK: missSink });

    expect(hit.status).toBe(0);
    expect(miss.status).toBe(0);
    expect(hit.stdout).toBe(miss.stdout);
    expect(hit.stderr).toBe('');
    expect(miss.stderr).toBe('');
    expect(hit.output).toBe(miss.output);
    expect(hit.output).toContain('notify=false');
    expect(hit.output).toContain('conclusion=success');
    expect(hit.output).toContain('marker=');
    expect(publicBody(hit.stdout)).toBe('ok\n');
    expect(publicBody(hit.stdout).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(publicBody(hit.stdout).toLowerCase().includes('match')).toBe(false);
    expect(publicBody(hit.stdout).toLowerCase().includes('fail')).toBe(false);

    const hitRecord = JSON.parse(readFileSync(hitSink, 'utf8')) as {
      calls: { method: string; url: string }[];
      body: string;
    };
    const missRecord = JSON.parse(readFileSync(missSink, 'utf8')) as {
      calls: { method: string; url: string }[];
      body: string;
    };
    expect(hitRecord.calls).toEqual(missRecord.calls);
    expect(hitRecord.calls).toHaveLength(2);
    expect(hitRecord.body.length).toBe(missRecord.body.length);
    expect(hitRecord.body.includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(missRecord.body.includes('EXAMPLE_NAME_ALPHA')).toBe(false);
  });

  it('stays green and silent when the private token or repo is missing', () => {
    const dir = tempDir();
    writeMeta(dir, { association: 'CONTRIBUTOR', text: HIT });
    const sink = path.join(dir, 'private.json');
    const missingToken = runScan(dir, {
      CLIENT_LEAK_PATTERNS: PATTERN,
      LEAK_SCAN_PRIVATE_REPO: 'example/private-ops',
      LEAK_SCAN_PRIVATE_SINK: sink,
    });
    expect(missingToken.status).toBe(0);
    expect(publicBody(missingToken.stdout)).toBe('ok\n');
    expect(() => readFileSync(sink, 'utf8')).toThrow();
  });

  it('does not signal the same public repo', async () => {
    const calls: string[] = [];
    const result = await signalOutsider({
      matched: true,
      token: 'test-token',
      repo: 'example/public',
      sourceRepo: 'example/public',
      fetchImpl: async (url) => {
        calls.push(String(url));
        return { ok: true, json: async () => ({ private: true }) } as Response;
      },
    });
    expect(result.sent).toBe(false);
    expect(result.calls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('reports a gitleaks finding privately without echoing the finding', () => {
    const hitDir = tempDir();
    const missDir = tempDir();
    writeMeta(hitDir, { association: 'CONTRIBUTOR', text: MISS });
    writeMeta(missDir, { association: 'CONTRIBUTOR', text: MISS });
    const finding = {
      RuleID: 'example-rule',
      File: 'body.txt',
      Secret: 'EXAMPLE_NAME_ALPHA',
      Match: 'EXAMPLE_NAME_ALPHA',
    };
    writeFileSync(path.join(hitDir, 'gitleaks.json'), JSON.stringify([finding]));
    writeFileSync(path.join(missDir, 'gitleaks.json'), '[]');
    const shared = {
      CLIENT_LEAK_PATTERNS: PATTERN,
      GITLEAKS_REQUIRED: '1',
      LEAK_SCAN_PRIVATE_REPORT_TOKEN: 'test-token',
      LEAK_SCAN_PRIVATE_REPO: 'example/private-ops',
    };
    const hit = runScan(hitDir, {
      ...shared,
      LEAK_SCAN_PRIVATE_SINK: path.join(hitDir, 'private.json'),
    });
    const miss = runScan(missDir, {
      ...shared,
      LEAK_SCAN_PRIVATE_SINK: path.join(missDir, 'private.json'),
    });
    expect(hit.status).toBe(0);
    expect(hit.stdout).toBe(miss.stdout);
    expect(hit.output).toBe(miss.output);
    expect(publicBody(hit.stdout).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(publicBody(hit.stdout).includes('example-rule')).toBe(false);
    const hitRecord = JSON.parse(readFileSync(path.join(hitDir, 'private.json'), 'utf8')) as {
      calls: unknown[];
      body: string;
    };
    const missRecord = JSON.parse(readFileSync(path.join(missDir, 'private.json'), 'utf8')) as {
      calls: unknown[];
      body: string;
    };
    expect(hitRecord.calls).toHaveLength(missRecord.calls.length);
    expect(hitRecord.body.includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(hitRecord.body.includes('example-rule')).toBe(false);
    expect(hitRecord.body.includes('gitleaks')).toBe(true);
  });
});

describe('trusted author fail closed', () => {
  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])(
    'fails a %s match and passes a clean body',
    (association) => {
      expect(isTrustedAssociation(association)).toBe(true);
      const hitDir = tempDir();
      const missDir = tempDir();
      writeMeta(hitDir, { association, text: HIT });
      writeMeta(missDir, { association, text: MISS });
      const hit = runScan(hitDir, { CLIENT_LEAK_PATTERNS: PATTERN });
      const miss = runScan(missDir, { CLIENT_LEAK_PATTERNS: PATTERN });
      expect(hit.status).toBe(1);
      expect(hit.output).toContain('conclusion=failure');
      expect(hit.output).toContain('notify=true');
      expect(publicBody(hit.stdout)).toContain('Match text withheld.');
      expect(publicBody(hit.stdout).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
      expect(miss.status).toBe(0);
      expect(miss.output).toContain('conclusion=success');
      expect(miss.output).toContain('notify=false');
      expect(publicBody(miss.stdout)).toContain('[client-leak] clean.');
    },
  );

  it('fails closed when the pattern list is empty', () => {
    const dir = tempDir();
    writeMeta(dir, { association: 'OWNER', text: MISS });
    const result = runScan(dir, { CLIENT_LEAK_PATTERNS: '   \n' });
    expect(result.status).toBe(2);
    expect(result.output).toContain('conclusion=failure');
    expect(result.output).toContain('notify=false');
    expect(result.stdout).toContain('client_leak_patterns is empty. Failing closed.');
  });

  it('fails a code scan even when the author would be an outsider', () => {
    const hitDir = tempDir();
    const emptyDir = tempDir();
    writeMeta(hitDir, { association: 'CONTRIBUTOR', text: HIT });
    writeMeta(emptyDir, { association: 'CONTRIBUTOR', text: MISS });
    const hit = runScan(hitDir, { CLIENT_LEAK_PATTERNS: PATTERN, SCAN_MODE: 'code' });
    const empty = runScan(emptyDir, { CLIENT_LEAK_PATTERNS: '', SCAN_MODE: 'code' });
    expect(hit.status).toBe(1);
    expect(hit.output).toContain('conclusion=failure');
    expect(empty.status).toBe(2);
    expect(publicBody(hit.stdout).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
  });

  it('fails closed when a required gitleaks report is missing', () => {
    const dir = tempDir();
    writeMeta(dir, { association: 'MEMBER', text: MISS });
    const result = runScan(dir, { CLIENT_LEAK_PATTERNS: PATTERN, GITLEAKS_REQUIRED: '1' });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('gitleaks report missing. Failing closed.');
    expect(publicBody(result.stdout).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
  });
});

describe('event text selection', () => {
  it('prepares an issue without writing the body to stdout', () => {
    const dir = tempDir();
    const eventPath = path.join(dir, 'event.json');
    writeFileSync(
      eventPath,
      JSON.stringify({
        issue: {
          number: 12,
          title: 'Hello EXAMPLE_NAME_ALPHA',
          body: HIT,
          author_association: 'CONTRIBUTOR',
          html_url: 'https://github.com/example/public/issues/12',
          user: { login: 'octocat' },
        },
      }),
    );
    const result = spawnSync(process.execPath, [eventScript], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_EVENT_NAME: 'issues',
        GITHUB_REPOSITORY: 'example/public',
        LEAK_SCAN_DIR: dir,
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('prepared\n');
    expect(result.stdout.includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(result.stderr).toBe('');
    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as {
      association: string;
      parts: { field: string; text: string }[];
    };
    expect(meta.association).toBe('CONTRIBUTOR');
    expect(meta.parts.map((part) => part.field)).toEqual(['title', 'body']);
  });

  it('scans only the review the actor wrote, not the pull request body', () => {
    const run = '2026-12-05T00:00:00Z';
    const meta = buildMeta(
      'workflow_run',
      {
        workflow_run: {
          event: 'pull_request_review',
          created_at: run,
          actor: { login: 'octocat' },
        },
      },
      'example/public',
      {
        pull: {
          number: 7,
          title: `title ${HIT}`,
          body: HIT,
          author_association: 'CONTRIBUTOR',
          html_url: 'https://github.com/example/public/pull/7',
          user: { login: 'contributor' },
        },
        reviews: [
          {
            user: { login: 'octocat', type: 'User' },
            body: 'looks fine',
            author_association: 'MEMBER',
            submitted_at: run,
            html_url: 'https://github.com/example/public/pull/7#pullrequestreview-1',
          },
          {
            user: { login: 'someone', type: 'User' },
            body: HIT,
            author_association: 'NONE',
            submitted_at: run,
          },
        ],
      },
    );
    expect(meta.association).toBe('MEMBER');
    expect(meta.parts).toEqual([{ field: 'review', text: 'looks fine' }]);
    const decision = evaluateScan({
      association: meta.association,
      patternsRaw: PATTERN,
      parts: meta.parts,
    });
    expect(decision.conclusion).toBe('success');
    expect(decision.report).toBeNull();
  });

  it('keeps an outsider review match off the public result', () => {
    const run = '2026-12-05T00:00:00Z';
    const matched = buildMeta(
      'workflow_run',
      {
        workflow_run: {
          event: 'pull_request_review_comment',
          run_started_at: run,
          actor: { login: 'octocat' },
        },
      },
      'example/public',
      {
        pull: {
          number: 7,
          title: 'title',
          body: 'body',
          html_url: 'https://github.com/example/public/pull/7',
        },
        reviewComments: [
          {
            user: { login: 'octocat', type: 'User' },
            body: HIT,
            author_association: 'CONTRIBUTOR',
            created_at: run,
            html_url: 'https://github.com/example/public/pull/7#discussion_r1',
          },
        ],
      },
    );
    const clean = buildMeta(
      'workflow_run',
      {
        workflow_run: {
          event: 'pull_request_review_comment',
          run_started_at: run,
          actor: { login: 'octocat' },
        },
      },
      'example/public',
      {
        pull: {
          number: 7,
          title: 'title',
          body: 'body',
          html_url: 'https://github.com/example/public/pull/7',
        },
        reviewComments: [
          {
            user: { login: 'octocat', type: 'User' },
            body: MISS,
            author_association: 'CONTRIBUTOR',
            created_at: run,
            html_url: 'https://github.com/example/public/pull/7#discussion_r1',
          },
        ],
      },
    );
    const hit = evaluateScan({
      association: matched.association,
      patternsRaw: PATTERN,
      parts: matched.parts,
      repo: 'example/public',
      number: '7',
    });
    const miss = evaluateScan({
      association: clean.association,
      patternsRaw: PATTERN,
      parts: clean.parts,
      repo: 'example/public',
      number: '7',
    });
    expect(hit.lines).toEqual(miss.lines);
    expect(hit.conclusion).toBe('success');
    expect(hit.notify).toBe(false);
    expect(hit.report).not.toBeNull();
    expect(JSON.stringify(hit.report).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(miss.report).toBeNull();
  });

  it('resolves a relay pull request body through the API', async () => {
    const calls: string[] = [];
    const meta = await prepareMeta({
      eventName: 'workflow_run',
      repo: 'example/public',
      token: 'test-token',
      event: {
        workflow_run: {
          event: 'pull_request',
          head_sha: HEAD,
          pull_requests: [{ number: 7 }],
          actor: { login: 'octocat' },
        },
      },
      fetchImpl: async (url) => {
        calls.push(String(url));
        return {
          ok: true,
          json: async () => ({
            number: 7,
            state: 'open',
            title: 'Hello',
            body: HIT,
            author_association: 'OWNER',
            html_url: 'https://github.com/example/public/pull/7',
            user: { login: 'octocat' },
            head: { sha: HEAD },
            base: { ref: 'test' },
          }),
        } as Response;
      },
    });
    expect(calls.some((url) => url.includes('/pulls/7'))).toBe(true);
    expect(meta.association).toBe('OWNER');
    expect(meta.parts.map((part: { text: string }) => part.text).join('\n')).toContain(
      'EXAMPLE_NAME_ALPHA',
    );
    const decision = evaluateScan({
      association: meta.association,
      patternsRaw: PATTERN,
      parts: meta.parts,
    });
    expect(decision.conclusion).toBe('failure');
    expect(decision.report).toBeNull();
  });

  it('fails closed when the relay cannot resolve an author', async () => {
    const meta = await prepareMeta({
      eventName: 'workflow_run',
      repo: 'example/public',
      token: '',
      event: { workflow_run: { event: 'pull_request', head_sha: HEAD } },
    });
    expect(meta.unresolved).toBe(true);
    const missingReview = buildMeta(
      'workflow_run',
      {
        workflow_run: {
          event: 'pull_request_review',
          created_at: '2026-12-05T00:00:00Z',
          actor: { login: 'octocat' },
        },
      },
      'example/public',
      {
        pull: { number: 7, author_association: 'MEMBER', title: 'title', body: HIT },
        reviews: [],
      },
    );
    expect(missingReview.unresolved).toBe(true);
    const hit = evaluateScan({
      association: '',
      unresolved: true,
      patternsRaw: PATTERN,
      parts: [{ field: 'body', text: HIT }],
    });
    const miss = evaluateScan({
      association: '',
      unresolved: true,
      patternsRaw: PATTERN,
      parts: [{ field: 'body', text: MISS }],
    });
    expect(hit.lines).toEqual(miss.lines);
    expect(hit.conclusion).toBe('failure');
    expect(hit.report).toBeNull();
    expect(miss.report).toBeNull();
  });

  it('drops bot review text and items outside the actor window fallback', () => {
    const items = selectActorItems(
      [
        {
          user: { login: 'octocat', type: 'Bot' },
          body: HIT,
          submitted_at: '2026-12-05T00:00:00Z',
        },
        {
          user: { login: 'octocat', type: 'User' },
          body: 'older',
          submitted_at: '2026-01-01T00:00:00Z',
        },
      ],
      'octocat',
      '2026-12-05T00:00:00Z',
    );
    expect(items).toEqual([
      {
        user: { login: 'octocat', type: 'User' },
        body: 'older',
        submitted_at: '2026-01-01T00:00:00Z',
      },
    ]);
  });
});

describe('outsider signal call parity', () => {
  const shared = {
    token: 'test-token',
    repo: 'example/private-ops',
    sourceRepo: 'example/public',
    eventName: 'issues',
    number: '12',
    actor: 'octocat',
    association: 'CONTRIBUTOR',
  };

  function fetchPrivate(calls: { url: string; method: string; body: string }[]) {
    return async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (String(url).endsWith('/dispatches')) {
        return { ok: true, json: async () => ({}) } as Response;
      }
      return { ok: true, json: async () => ({ private: true }) } as Response;
    };
  }

  it('uses the same outbound calls for a match and a clean post', async () => {
    const hitCalls: { url: string; method: string; body: string }[] = [];
    const missCalls: { url: string; method: string; body: string }[] = [];
    const hit = await signalOutsider({
      ...shared,
      matched: true,
      scanner: 'patterns',
      fetchImpl: fetchPrivate(hitCalls),
    });
    const miss = await signalOutsider({
      ...shared,
      matched: false,
      scanner: 'none',
      fetchImpl: fetchPrivate(missCalls),
    });
    expect(hit.calls.map((call) => `${call.method} ${call.url}`)).toEqual(
      miss.calls.map((call) => `${call.method} ${call.url}`),
    );
    expect(hit.calls).toHaveLength(2);
    expect(hitCalls.map((call) => call.method)).toEqual(['GET', 'POST']);
    expect(missCalls.map((call) => call.method)).toEqual(['GET', 'POST']);
    expect(hitCalls[1]?.body.length).toBe(missCalls[1]?.body.length);
    expect(hitCalls[1]?.body.includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(dispatchBody({ ...shared, matched: true, scanner: 'patterns' }).length).toBe(
      dispatchBody({ ...shared, matched: false, scanner: 'none' }).length,
    );
  });

  it('skips the dispatch when the repo is public or the visibility read fails', async () => {
    const publicCalls: string[] = [];
    const failedCalls: string[] = [];
    const visible = await signalOutsider({
      ...shared,
      matched: true,
      scanner: 'patterns',
      fetchImpl: async (url) => {
        publicCalls.push(String(url));
        return { ok: true, json: async () => ({ private: false }) } as Response;
      },
    });
    const failed = await signalOutsider({
      ...shared,
      matched: false,
      scanner: 'none',
      fetchImpl: async (url) => {
        failedCalls.push(String(url));
        return { ok: false, json: async () => ({}) } as Response;
      },
    });
    const matchedFail = await signalOutsider({
      ...shared,
      matched: true,
      scanner: 'patterns',
      fetchImpl: async () => {
        throw new Error('down');
      },
    });
    expect(visible.sent).toBe(false);
    expect(visible.calls).toHaveLength(1);
    expect(publicCalls.some((url) => url.endsWith('/dispatches'))).toBe(false);
    expect(failed.calls).toHaveLength(1);
    expect(failedCalls.some((url) => url.endsWith('/dispatches'))).toBe(false);
    expect(matchedFail.sent).toBe(false);
    expect(matchedFail.calls).toHaveLength(1);
  });
});

describe('unresolved author association', () => {
  it('fails closed the same way for a match and a clean post', () => {
    const hitDir = tempDir();
    const missDir = tempDir();
    writeMeta(hitDir, { association: '', text: HIT });
    writeMeta(missDir, { association: '', text: MISS });
    const hitMeta = JSON.parse(readFileSync(path.join(hitDir, 'meta.json'), 'utf8')) as {
      unresolved?: boolean;
    };
    hitMeta.unresolved = true;
    const missMeta = JSON.parse(readFileSync(path.join(missDir, 'meta.json'), 'utf8')) as {
      unresolved?: boolean;
    };
    missMeta.unresolved = true;
    writeFileSync(path.join(hitDir, 'meta.json'), JSON.stringify(hitMeta));
    writeFileSync(path.join(missDir, 'meta.json'), JSON.stringify(missMeta));
    const shared = {
      CLIENT_LEAK_PATTERNS: PATTERN,
      LEAK_SCAN_PRIVATE_REPORT_TOKEN: 'test-token',
      LEAK_SCAN_PRIVATE_REPO: 'example/private-ops',
    };
    const hit = runScan(hitDir, {
      ...shared,
      LEAK_SCAN_PRIVATE_SINK: path.join(hitDir, 'private.json'),
    });
    const miss = runScan(missDir, {
      ...shared,
      LEAK_SCAN_PRIVATE_SINK: path.join(missDir, 'private.json'),
    });
    expect(hit.status).toBe(2);
    expect(miss.status).toBe(2);
    expect(hit.stdout).toBe(miss.stdout);
    expect(hit.output).toBe(miss.output);
    expect(hit.output).toContain('conclusion=failure');
    expect(hit.output).toContain('notify=false');
    expect(publicBody(hit.stdout)).toContain('author association unresolved. Failing closed.');
    expect(publicBody(hit.stdout).toLowerCase().includes('match')).toBe(false);
    expect(publicBody(hit.stdout).includes('EXAMPLE_NAME_ALPHA')).toBe(false);
    expect(() => readFileSync(path.join(hitDir, 'private.json'), 'utf8')).toThrow();
    expect(() => readFileSync(path.join(missDir, 'private.json'), 'utf8')).toThrow();
  });
});

describe('workflow contract', () => {
  const workflow = read('.github/workflows/issue-leak-scan.yml');
  const leaks = read('.github/workflows/check-client-leaks.yml');
  const relay = read('.github/workflows/pr-event-relay.yml');
  const reviewRelay = read('.github/workflows/pr-review-relay.yml');

  it('keeps the job name and reads the secret in the scanning job', () => {
    expect(workflow).toContain('name: Client / prospect name leak scan');
    expect(workflow).toContain('CLIENT_LEAK_PATTERNS: ${{ secrets.CLIENT_LEAK_PATTERNS }}');
    expect(workflow).toContain('node scripts/ci/issue-leak-scan.mjs');
    const secretAt = workflow.indexOf('CLIENT_LEAK_PATTERNS: ${{ secrets.CLIENT_LEAK_PATTERNS }}');
    const scanAt = workflow.indexOf('node scripts/ci/issue-leak-scan.mjs');
    expect(secretAt).toBeGreaterThan(0);
    expect(scanAt).toBeGreaterThan(secretAt);
    expect(workflow.includes('issue-leak-scan-reusable')).toBe(false);
    expect(workflow.includes('secrets: inherit')).toBe(false);
    expect(workflow.includes('upload-artifact')).toBe(false);
    expect(workflow.includes('echo "$CLIENT_LEAK_PATTERNS"')).toBe(false);
    expect(workflow.includes('echo ${CLIENT_LEAK_PATTERNS}')).toBe(false);
    expect(workflow).toContain("steps.scan.outputs.notify == 'true'");
    expect(workflow).toContain("steps.scan.outputs.conclusion == 'failure'");
    expect(workflow.indexOf("steps.scan.outputs.notify == 'true'")).toBeLessThan(
      workflow.indexOf('issues.createComment'),
    );
    expect(workflow).toContain('ref: ${{ github.workflow_sha }}');
    expect(workflow.includes('pull_request_target')).toBe(false);
    expect(workflow).toContain('pull-requests: read');
    expect(workflow.includes('pull-requests: write')).toBe(false);
    const paths = read('scripts/validate/security-paths.shared.json');
    expect(paths).toContain('.github/workflows/issue-leak-scan');
    expect(paths).toContain('.github/workflows/pr-review-relay');
    expect(paths).toContain('scripts/ci/issue-leak-scan');
    expect(paths).toContain('scripts/ci/issue-leak-event');
  });

  it('keeps push and pull request code scans fail closed', () => {
    expect(leaks).toContain('name: Client / prospect name leak scan');
    expect(leaks).toContain('bash trusted-scanner/scripts/check-client-leaks.sh scan-tree');
    expect(leaks.includes('continue-on-error')).toBe(false);
    expect(leaks.includes('author_association')).toBe(false);
    expect(leaks.includes('LEAK_SCAN_PRIVATE')).toBe(false);
  });

  it('relays reviews without giving the relay a secret', () => {
    expect(relay).toContain('permissions: {}');
    expect(relay.includes('secrets.')).toBe(false);
    expect(reviewRelay).toContain('name: PR Review Relay');
    expect(reviewRelay).toContain('permissions: {}');
    expect(reviewRelay).toContain('pull_request_review:');
    expect(reviewRelay).toContain('pull_request_review_comment:');
    expect(reviewRelay.includes('secrets.')).toBe(false);
    expect(reviewRelay.includes('actions/checkout')).toBe(false);
    expect(reviewRelay.includes('upload-artifact')).toBe(false);
    expect(workflow).toContain('workflows: [PR Event Relay, PR Review Relay]');
  });
});
