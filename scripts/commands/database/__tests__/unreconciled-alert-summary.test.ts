import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { RELEVANT_STRIPE_WEBHOOK_EVENTS } from '../../../../packages/contracts/src/stripe-webhook-events.js';
import {
  KNOWN_EVENT_TYPES,
  renderUnreconciledIssueBody,
  safeErrorCode,
  safeEventType,
  summarizeUnreconciledRows,
  summaryFromPayload,
} from '../unreconciled-alert-summary.js';

const NOW = new Date('2026-12-29T12:00:00Z');
const ROOT = process.cwd();
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'unrecon-alert-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ids = [
  'cus_TESTBUYER01',
  'in_TESTINVOICE01',
  'pi_TESTPAY01',
  'cs_TESTSESSION01',
  'sub_TESTSUB01',
  'ch_TESTCHARGE01',
  'evt_TESTEVENT02',
];

const buyerRows = [
  {
    event_id: 'cron-orphan:cus_TESTBUYER01',
    event_type: 'customer.orphaned',
    customer_id: 'cus_TESTBUYER01',
    stripe_object_id: 'in_TESTINVOICE01',
    error_trace: 'buyer@example.com pi_TESTPAY01 ch_TESTCHARGE01',
    created_at: '2026-09-24T06:00:00Z',
    name: 'Example Buyer',
    amount: 30000,
  },
  {
    eventId: 'evt_TESTEVENT02',
    eventType: 'checkout.session.completed',
    customerId: 'cus_TESTBUYER02',
    stripeObjectId: 'cs_TESTSESSION01',
    subscription: 'sub_TESTSUB01',
    error: 'contact other.person@example.org',
    createdAt: '2026-12-28T12:00:00Z',
  },
];

const unsafeTypes = [
  'buyer@example.com',
  'customer.orphaned buyer@example.com',
  'checkout.session.completed.buyer@example.com',
  'customer.buyer@example.com.updated',
  ...ids,
  ...ids.map((id) => `customer.orphaned.${id}`),
  ...ids.map((id) => `${id}:checkout.session.completed`),
  'customer.orphaned\nbuyer@example.com',
  'Customer.Orphaned',
  ' customer.orphaned ',
  'john.doe',
  'john_doe',
  '__proto__',
  'constructor',
  'toString',
  '',
];

const HEX_RE = /\b[a-f0-9]{8,}\b/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const STRIPE_ID_RE = /(?:cus|in|pi|cs|sub|ch|evt)_[A-Za-z0-9]+/i;

function assertPublicSafe(body: string): void {
  expect(body).not.toMatch(EMAIL_RE);
  expect(body).not.toMatch(STRIPE_ID_RE);
  expect(body).not.toMatch(HEX_RE);
  expect(body).not.toMatch(/references?|opaque|\brefs?\b/i);
  expect(body).not.toContain('@');
  expect(body).not.toContain('Example Buyer');
  expect(body).not.toContain('30000');
  expect(body).not.toContain('john');
  for (const id of ['cron-orphan:cus_TESTBUYER01', ...ids]) {
    const hash = createHash('sha256')
      .update(`revealui-reconciliation-alert-v1:${id}`)
      .digest('hex');
    expect(body).not.toContain(hash.slice(0, 8));
  }
}

describe('unreconciled alert summary', () => {
  it('renders only counts, known event types, and age buckets', () => {
    const summary = summarizeUnreconciledRows(buyerRows, NOW);
    expect(Object.keys(summary).sort()).toEqual(['byAge', 'byEventType', 'count']);
    const body = renderUnreconciledIssueBody(summary, NOW);
    assertPublicSafe(body);
    assertPublicSafe(JSON.stringify(summary));
    expect(body).toContain('**2** unresolved reconciliation record(s).');
    expect(body).toContain('customer.orphaned: 1');
    expect(body).toContain('checkout.session.completed: 1');
    expect(body).toContain('over 30 days: 1');
    expect(body).toContain('1 to 7 days: 1');
    expect(body).toContain('admin reconciliation table');
  });

  it('allows only the event types handled by webhooks and reconciliation', () => {
    expect([...KNOWN_EVENT_TYPES].sort()).toEqual(
      [
        ...RELEVANT_STRIPE_WEBHOOK_EVENTS,
        'customer.orphaned',
        'subscription.unsynced',
        'entitlement.drift',
        'entitlement.unresolved-tier',
      ].sort(),
    );
    for (const type of KNOWN_EVENT_TYPES) expect(safeEventType(type)).toBe(type);
    for (const type of [...unsafeTypes, null, undefined, 42, {}]) {
      expect(safeEventType(type)).toBe('other');
    }
  });

  it('maps embedded emails, ids, and other unknown event types to other', () => {
    const rows = unsafeTypes.map((event_type) => ({
      event_type,
      created_at: '2026-09-24T06:00:00Z',
    }));
    const summary = summarizeUnreconciledRows([...rows, ...buyerRows], NOW);
    expect(summary.byEventType).toEqual({
      other: unsafeTypes.length,
      'customer.orphaned': 1,
      'checkout.session.completed': 1,
    });
    assertPublicSafe(renderUnreconciledIssueBody(summary, NOW));
    assertPublicSafe(JSON.stringify(summary));

    const aliased = rows.map((row) => ({ eventType: row.event_type, createdAt: row.created_at }));
    assertPublicSafe(JSON.stringify(summarizeUnreconciledRows(aliased, NOW)));
  });

  it('summarizes a legacy rows payload without copying row fields', () => {
    const summary = summaryFromPayload({ count: 2, rows: buyerRows }, NOW);
    expect(summary.count).toBe(2);
    expect(Object.keys(summary).sort()).toEqual(['byAge', 'byEventType', 'count']);
    assertPublicSafe(renderUnreconciledIssueBody(summary, NOW));
  });

  it('drops unsafe event types and any references from a summary payload', () => {
    const byEventType = Object.fromEntries([
      ...unsafeTypes.map((type) => [type, 1] as const),
      ['customer.orphaned', 1] as const,
    ]);
    const payload = {
      count: unsafeTypes.length + 1,
      byEventType,
      byAge: { 'over 30 days': 2, cus_TESTBUYER01: 4 },
      refs: ['8a535e61355f', 'be5572bd1279', 'cus_TESTBUYER01'],
    };
    const summary = summaryFromPayload(payload, NOW);
    expect(summary.byEventType).toEqual({ other: unsafeTypes.length, 'customer.orphaned': 1 });
    expect(JSON.stringify(summary)).not.toContain('refs');
    const body = renderUnreconciledIssueBody(summary, NOW);
    assertPublicSafe(body);
    expect(body).not.toContain('8a535e61355f');
    // The renderer also filters a summary that was not produced by the helpers.
    assertPublicSafe(renderUnreconciledIssueBody(payload, NOW));
  });

  it('renders the same safe body through the workflow renderer CLI', () => {
    const dir = tempDir();
    const input = join(dir, 'unrecon.json');
    writeFileSync(
      input,
      JSON.stringify({
        count: 3,
        rows: [...buyerRows, { event_type: 'customer.orphaned ch_TESTCHARGE01 buyer@example.com' }],
      }),
    );
    const args = [
      '--import',
      'tsx',
      'scripts/commands/database/render-unreconciled-issue.ts',
      input,
    ];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: ROOT });
    expect(result.status).toBe(0);
    assertPublicSafe(result.stdout);
    expect(result.stdout).toContain('**3** unresolved reconciliation record(s).');
    expect(result.stdout).toContain('- other: 1');

    writeFileSync(input, 'invalid buyer@example.com');
    const bad = spawnSync(process.execPath, args, { encoding: 'utf8', cwd: ROOT });
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe('');
    assertPublicSafe(bad.stderr);
  });

  it('keeps the workflow from embedding query rows in the issue body', () => {
    const workflow = readFileSync('.github/workflows/webhook-reconciliation.yml', 'utf8');
    expect(workflow).toContain('render-unreconciled-issue.ts');
    expect(workflow).not.toContain("jq '.rows'");
    expect(workflow).not.toContain('echo "$ROWS"');
    expect(workflow).not.toContain('cat /tmp/unrecon.err');
    expect(workflow).toContain('gh issue comment "$EXISTING" --body-file /tmp/issue-body.md');
    expect(workflow).toContain('--label "webhook-reconciliation"');
  });
});

const DB_URL = 'postgresql://testuser:testpass@db-private.example.internal:5432/testdb';
const RAW_DB_MESSAGE =
  'connect to db-private.example.internal:5432 failed for buyer@example.com ch_TESTCHARGE01 ' +
  DB_URL;

const PG_MOCK = `
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const mode = process.env.MOCK_MODE;
function failure() {
  if (mode === 'string') return process.env.MOCK_MESSAGE;
  if (mode === 'hostile') {
    return {
      get code() {
        throw new Error(process.env.MOCK_MESSAGE);
      },
    };
  }
  const error = new Error(process.env.MOCK_MESSAGE);
  error.code = process.env.MOCK_CODE;
  error.detail = process.env.MOCK_MESSAGE;
  error.hostname = 'db-private.example.internal';
  return error;
}
class Client extends EventEmitter {
  async connect() {
    if (['connect', 'hostile', 'string'].includes(mode)) throw failure();
  }
  async query(sql) {
    if (sql.includes('to_regclass')) {
      if (mode === 'table') throw failure();
      return { rows: [{ exists: mode !== 'missing' }] };
    }
    if (mode === 'query') throw failure();
    if (mode === 'event') this.emit('error', failure());
    if (sql.includes('event_id') || sql.includes('customer_id') || sql.includes('error_trace')) {
      throw new Error('unexpected column selection');
    }
    return { rows: JSON.parse(process.env.MOCK_ROWS) };
  }
  async end() {
    if (mode === 'close') throw failure();
  }
}
const pg = Module.createRequire(process.cwd() + '/package.json')('pg');
for (const method of ['connect', 'query', 'end']) {
  pg.Client.prototype[method] = function (...args) {
    return Client.prototype[method].apply(this, args);
  };
}
const on = pg.Client.prototype.on;
pg.Client.prototype.on = function (...args) {
  if (mode === 'constructor') throw failure();
  return on.apply(this, args);
};
`;

function runCheck(mode: string, code = '') {
  const dir = tempDir();
  const preload = join(dir, 'mock-pg.cjs');
  writeFileSync(preload, PG_MOCK);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: mode === 'missing-url' ? '' : DB_URL,
    POSTGRES_URL: '',
    NODE_OPTIONS: '',
    MOCK_MODE: mode,
    MOCK_CODE: code,
    MOCK_MESSAGE: RAW_DB_MESSAGE,
    MOCK_ROWS: JSON.stringify([
      ...buyerRows,
      {
        event_type: 'customer.orphaned evt_TESTEVENT02 buyer@example.com',
        created_at: NOW.toISOString(),
      },
    ]),
  };
  return spawnSync(
    process.execPath,
    ['--require', preload, '--import', 'tsx', 'scripts/commands/database/check-unreconciled.ts'],
    { encoding: 'utf8', cwd: ROOT, env, timeout: 15000 },
  );
}

function assertNoDbDetails(output: string): void {
  for (const value of [
    RAW_DB_MESSAGE,
    DB_URL,
    'db-private.example.internal',
    'testuser',
    'testpass',
    'postgresql://',
    'buyer@example.com',
    'ch_TESTCHARGE01',
  ]) {
    expect(output).not.toContain(value);
  }
}

function runWorkflowQuery(extra: { stdout: string; stderr: string; status: number }) {
  const dir = tempDir();
  const workflow = parse(readFileSync('.github/workflows/webhook-reconciliation.yml', 'utf8'));
  const step = workflow.jobs.check.steps.find((s: { id?: string }) => s.id === 'query');
  const stdoutFile = join(dir, 'stdout');
  const stderrFile = join(dir, 'stderr');
  const outputFile = join(dir, 'github-output');
  writeFileSync(stdoutFile, extra.stdout);
  writeFileSync(stderrFile, extra.stderr);
  writeFileSync(outputFile, '');
  const mock = [
    'pnpm() {',
    '  cat "$FIXTURE_STDOUT"',
    '  cat "$FIXTURE_STDERR" >&2',
    '  return "$FIXTURE_STATUS"',
    '}',
    '',
  ].join('\n');
  const script =
    mock +
    (step.run as string)
      .replaceAll('/tmp/unrecon.json', join(dir, 'unrecon.json'))
      .replaceAll('/tmp/unrecon.err', join(dir, 'unrecon.err'));
  const result = spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8',
    cwd: ROOT,
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      FIXTURE_STDOUT: stdoutFile,
      FIXTURE_STDERR: stderrFile,
      FIXTURE_STATUS: String(extra.status),
    },
  });
  const githubOutput = readFileSync(outputFile, 'utf8');
  return { ...result, githubOutput, all: result.stdout + result.stderr + githubOutput };
}

describe('reconciliation database errors', () => {
  it.each([
    ['constructor', '28P01', '28P01'],
    ['connect', 'ENOTFOUND', 'ENOTFOUND'],
    ['table', '42501', '42501'],
    ['query', '42703', '42703'],
    ['event', '57P01', '57P01'],
    ['query', DB_URL, 'UNKNOWN'],
    ['query', 'ABCDE', 'UNKNOWN'],
    ['hostile', '', 'UNKNOWN'],
    ['string', '', 'UNKNOWN'],
  ])('hides raw database errors (%s, case %#)', (mode, code, expected) => {
    const result = runCheck(mode, code);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim()).toBe(`Unreconciled check failed: ${expected}`);
    assertNoDbDetails(result.stdout + result.stderr);

    const workflow = runWorkflowQuery({
      stdout: result.stdout,
      stderr: result.stderr,
      status: result.status ?? 2,
    });
    expect(workflow.status).toBe(1);
    expect(workflow.stdout).toContain(`Check script failed with exit code 2: ${expected}`);
    assertNoDbDetails(workflow.all);
  });

  it('never prints unexpected stderr from the workflow', () => {
    const result = runWorkflowQuery({
      stdout: RAW_DB_MESSAGE,
      stderr: [
        RAW_DB_MESSAGE,
        'Unreconciled check failed: db-private.example.internal',
        '::error::buyer@example.com',
        '',
      ].join('\n'),
      status: 2,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Check script failed with exit code 2: UNKNOWN');
    assertNoDbDetails(result.all);
  });

  it('rejects a nonnumeric count without printing it', () => {
    for (const stdout of [JSON.stringify({ count: RAW_DB_MESSAGE }), RAW_DB_MESSAGE]) {
      const result = runWorkflowQuery({ stdout, stderr: '', status: 1 });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('INVALID_SUMMARY');
      assertNoDbDetails(result.all);
    }
  });

  it('reports a missing database configuration with a fixed code', () => {
    const result = runCheck('missing-url');
    expect(result.status).toBe(2);
    expect(result.stderr.trim()).toBe('Unreconciled check failed: DATABASE_URL_MISSING');
    expect(safeErrorCode(null)).toBe('UNKNOWN');
  });

  it('still emits only aggregate data and preserves exit codes on completion', () => {
    const found = runCheck('success');
    expect(found.status).toBe(1);
    expect(found.stderr).toBe('');
    expect(JSON.parse(found.stdout)).toMatchObject({
      count: 3,
      byEventType: { 'customer.orphaned': 1, 'checkout.session.completed': 1, other: 1 },
    });
    assertPublicSafe(found.stdout);
    const workflow = runWorkflowQuery({ stdout: found.stdout, stderr: '', status: 1 });
    expect(workflow.status).toBe(0);
    expect(workflow.githubOutput).toContain('count=3');

    const missing = runCheck('missing');
    expect(missing.status).toBe(0);
    expect(JSON.parse(missing.stdout)).toEqual({
      count: 0,
      byEventType: {},
      byAge: {},
      note: 'table does not exist',
    });
  });
});

describe('combined reconciliation database protections', () => {
  const neonUrl = 'postgresql://testuser:testpass@ep-example.neon.tech/testdb';

  function runDetailed(args: string[], ci = false) {
    const dir = tempDir();
    const preload = join(dir, 'mock-pg.cjs');
    const configFile = join(dir, 'config.json');
    writeFileSync(
      preload,
      `
const { writeFileSync } = require('node:fs');
const Module = require('node:module');
const pg = Module.createRequire(process.cwd() + '/package.json')('pg');
pg.Client.prototype.connect = async function () {
  writeFileSync(process.env.CONFIG_FILE, JSON.stringify({ ssl: this.connectionParameters.ssl }));
};
pg.Client.prototype.query = async function (sql) {
  if (sql.includes('to_regclass')) return { rows: [{ exists: 'unreconciled_webhooks' }] };
  return { rows: JSON.parse(process.env.MOCK_ROWS) };
};
pg.Client.prototype.end = async function () {};
`,
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: neonUrl,
      POSTGRES_URL: '',
      NODE_OPTIONS: '',
      CONFIG_FILE: configFile,
      MOCK_ROWS: JSON.stringify([buyerRows[0]]),
      CI: ci ? 'true' : '',
      GITHUB_ACTIONS: ci ? 'true' : '',
    };
    const result = spawnSync(
      process.execPath,
      [
        '--require',
        preload,
        '--import',
        'tsx',
        'scripts/commands/database/check-unreconciled.ts',
        ...args,
      ],
      { encoding: 'utf8', cwd: ROOT, env, timeout: 15000 },
    );
    return {
      ...result,
      config: (() => {
        try {
          return JSON.parse(readFileSync(configFile, 'utf8'));
        } catch {
          return null;
        }
      })(),
    };
  }

  it('verifies TLS and keeps default output aggregate', () => {
    const result = runDetailed([]);
    expect(result.status).toBe(1);
    expect(result.config.ssl).toMatchObject({ rejectUnauthorized: true });
    expect(JSON.parse(result.stdout)).toMatchObject({ count: 1 });
    expect(JSON.parse(result.stdout).rows).toBeUndefined();
    assertPublicSafe(result.stdout);
  });

  it('allows private detail only for a private operator', () => {
    const local = runDetailed(['--private-detail']);
    expect(local.status).toBe(1);
    expect(JSON.parse(local.stdout).rows).toHaveLength(1);
    expect(JSON.parse(local.stdout).rows[0].customerId).toBe('cus_TESTBUYER01');

    const ci = runDetailed(['--private-detail'], true);
    expect(ci.status).toBe(2);
    expect(ci.stdout).toBe('');
    expect(ci.stderr.trim()).toBe('Unreconciled check failed: PRIVATE_DETAIL_DISABLED_IN_CI');
    expect(ci.config).toBeNull();
  });
});
