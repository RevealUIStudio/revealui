/**
 * GAP-338: a failed admin audit self-test is reported to Sentry as one fixed
 * message with four tags. Nothing from the error reaches Sentry: no message,
 * cause, SQL, parameters, ids, original exception or extra data. The original
 * text stays on stderr. The admin beforeSend strips request, user and
 * breadcrumbs from the event.
 */

import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const assertAuditStorageEnv = vi.fn();
const installAuditStorage = vi.fn();
const auditStorageSelfTest = vi.fn(async (): Promise<void> => undefined);

vi.mock('@revealui/auth/audit-storage', () => ({
  assertAuditStorageEnv: (...args: unknown[]) => assertAuditStorageEnv(...args),
  installAuditStorage: (...args: unknown[]) => installAuditStorage(...args),
  auditStorageSelfTest: () => auditStorageSelfTest(),
}));

interface RecordedScope {
  tags: Record<string, string>;
  level?: string;
  fingerprint?: string[];
  calls: string[];
}

const scopes: RecordedScope[] = [];
const messages: unknown[][] = [];
const exceptions: unknown[][] = [];
const flush = vi.fn(async (_timeout?: number) => true);

vi.mock('@sentry/nextjs', () => ({
  withScope: (callback: (scope: unknown) => void) => {
    const recorded: RecordedScope = { tags: {}, calls: [] };
    scopes.push(recorded);
    callback({
      setTag: (key: string, value: string) => {
        recorded.calls.push('setTag');
        recorded.tags[key] = value;
      },
      setLevel: (level: string) => {
        recorded.calls.push('setLevel');
        recorded.level = level;
      },
      setFingerprint: (fingerprint: string[]) => {
        recorded.calls.push('setFingerprint');
        recorded.fingerprint = fingerprint;
      },
      setContext: () => recorded.calls.push('setContext'),
      setExtra: () => recorded.calls.push('setExtra'),
      setUser: () => recorded.calls.push('setUser'),
    });
  },
  captureMessage: (...args: unknown[]) => {
    messages.push(args);
  },
  captureException: (...args: unknown[]) => {
    exceptions.push(args);
  },
  flush: (timeout?: number) => flush(timeout),
}));

/** Same shape as @revealui/security's AuditWriteError: carries the event and the cause. */
class AuditWriteError extends Error {
  constructor(
    public readonly event: Record<string, unknown>,
    public readonly cause: unknown,
  ) {
    super(
      `Audit write failed for event ${String(event.id)} (${String(event.type)}): ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'AuditWriteError';
  }
}

// Fabricated endpoint ids only. The real endpoint ids never appear in tests.
const TEST_PG17 = 'ep-test-alpha-00000001';
const TEST_PG18 = 'ep-test-bravo-00000002';
const TEST_STAGING = 'ep-test-charlie-00000003';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Allowlist built from the fabricated ids, with the same labels as the real map. */
const TEST_DB_TARGETS = new Map([
  [sha256(TEST_PG17), 'prod_pg17'],
  [sha256(TEST_PG18), 'prod_pg18'],
  [sha256(TEST_STAGING), 'staging'],
] as const);

const FAKE_PG17_URL =
  'postgresql://owner:db-password@ep-test-alpha-00000001-pooler.c-3.us-east-1.aws.neon.tech/neondb?sslmode=require';

const EVENT_ID = '3f1c2b7e-9a41-4d0e-8c55-0b6d2a7e1f10';
const ACTOR_ID = 'actor-secret-123';

function writeFailure(code = '42883'): AuditWriteError {
  const driver = Object.assign(
    new Error('function generate_series(integer, text) does not exist'),
    { code },
  );
  const wrapped = new Error('Failed query: SELECT nextval(...) FROM generate_series(1, $1)', {
    cause: driver,
  });
  return new AuditWriteError(
    {
      id: EVENT_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'security.audit_self_test',
      severity: 'low',
      actor: { id: ACTOR_ID, type: 'system' },
      action: 'audit-storage-self-test',
      result: 'success',
      metadata: { secret: 'payload-value' },
    },
    wrapped,
  );
}

function everythingSent(): string {
  return JSON.stringify({ scopes, messages, exceptions });
}

describe('admin audit self-test failure reporting (GAP-338)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    scopes.length = 0;
    messages.length = 0;
    exceptions.length = 0;
    flush.mockResolvedValue(true);
    auditStorageSelfTest.mockResolvedValue(undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__process-exit-called__');
    }) as never);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('serverless: a failed self-test sends one fixed message with eight tags only', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('POSTGRES_URL', FAKE_PG17_URL);
    vi.stubEnv('VERCEL_REGION', 'sfo1');
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('RUNTIME_INIT', '');
    auditStorageSelfTest.mockRejectedValueOnce(writeFailure());

    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    expect(messages[0]).toEqual(['admin_audit_self_test_failed']);
    expect(exceptions).toHaveLength(0);
    expect(scopes[0]?.tags).toEqual({
      check: 'audit_self_test',
      stage: 'write',
      sqlstate: '42883',
      reason: 'function_resolution',
      db_target: 'other',
      region: 'sfo1',
      vercel_env: 'production',
      boot_mode: 'serverless',
    });
    expect(scopes[0]?.level).toBe('error');
    expect(scopes[0]?.fingerprint).toEqual(['admin-audit-self-test-failed']);
    // Only tags, level and fingerprint are set: no context, extra data or user.
    expect(new Set(scopes[0]?.calls)).toEqual(new Set(['setTag', 'setLevel', 'setFingerprint']));
    expect(flush).toHaveBeenCalledWith(2000);

    // The same failure is still on stderr, with its full text.
    const written = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(written).toContain('SELF-TEST FAILED');
    expect(written).toContain(EVENT_ID);

    const sent = everythingSent();
    for (const secret of [
      EVENT_ID,
      ACTOR_ID,
      'payload-value',
      'Failed query',
      'generate_series',
      '$1',
      'AuditWriteError',
      'ep-test-alpha',
      'neon.tech',
      'db-password',
      'neondb',
    ]) {
      expect(sent).not.toContain(secret);
    }
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('forge boot: the failure is reported before the process exits', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('RUNTIME_INIT', 'true');
    auditStorageSelfTest.mockRejectedValueOnce(writeFailure());

    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();

    expect(messages).toHaveLength(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('a healthy self-test reports nothing', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();
    await new Promise((resolve) => setImmediate(resolve));

    expect(auditStorageSelfTest).toHaveBeenCalledTimes(1);
    expect(messages).toHaveLength(0);
  });

  it('never throws when Sentry itself fails', async () => {
    const { reportAuditSelfTestFailure } = await import('../lib/audit-self-test-report');
    const broken = {
      withScope: () => {
        throw new Error('sentry down');
      },
      captureMessage: () => undefined,
      flush: async () => true,
    };
    await expect(reportAuditSelfTestFailure(writeFailure(), broken)).resolves.toBeUndefined();
  });
});

describe('classifyRuntimeLocation', () => {
  it('uses closed lists and never echoes an unknown value', async () => {
    const { classifyRuntimeLocation } = await import('../lib/audit-self-test-report');
    expect(classifyRuntimeLocation({ VERCEL_REGION: 'iad1', VERCEL_ENV: 'preview' })).toEqual({
      region: 'iad1',
      vercel_env: 'preview',
      boot_mode: 'serverless',
    });
    expect(classifyRuntimeLocation({})).toEqual({
      region: 'none',
      vercel_env: 'none',
      boot_mode: 'serverless',
    });
    const odd = classifyRuntimeLocation({
      VERCEL_REGION: 'secret-region-9',
      VERCEL_ENV: 'my-customer-env',
      RUNTIME_INIT: 'true',
    });
    expect(odd).toEqual({ region: 'other', vercel_env: 'other', boot_mode: 'forge' });
    expect(JSON.stringify(odd)).not.toContain('secret');
  });
});

describe('classifyDbTarget', () => {
  const url = (endpoint: string) =>
    `postgresql://owner:db-password@${endpoint}.c-3.us-east-1.aws.neon.tech/neondb`;

  it('maps known endpoints to fixed labels, pooled or direct, and never returns the host', async () => {
    const { classifyDbTarget } = await import('../lib/audit-self-test-report');
    expect(classifyDbTarget({ POSTGRES_URL: url(`${TEST_PG17}-pooler`) }, TEST_DB_TARGETS)).toBe(
      'prod_pg17',
    );
    expect(classifyDbTarget({ POSTGRES_URL: url(TEST_PG17) }, TEST_DB_TARGETS)).toBe('prod_pg17');
    expect(classifyDbTarget({ DATABASE_URL: url(TEST_PG18) }, TEST_DB_TARGETS)).toBe('prod_pg18');
    expect(classifyDbTarget({ POSTGRES_URL: url(`${TEST_STAGING}-pooler`) }, TEST_DB_TARGETS)).toBe(
      'staging',
    );
    expect(
      classifyDbTarget({ POSTGRES_URL: url('ep-test-unknown-00000009') }, TEST_DB_TARGETS),
    ).toBe('other');
    // Without an injected map the fabricated ids are unknown to the real allowlist.
    expect(classifyDbTarget({ POSTGRES_URL: url(TEST_PG17) })).toBe('other');
  });

  it('the real allowlist has three distinct SHA-256 entries with the three labels', async () => {
    const { DB_TARGET_BY_ENDPOINT_HASH } = await import('../lib/audit-self-test-report');
    const keys = [...DB_TARGET_BY_ENDPOINT_HASH.keys()];
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) {
      expect(key).toHaveLength(64);
      for (const ch of key) {
        const isDigit = ch >= '0' && ch <= '9';
        const isHexLower = ch >= 'a' && ch <= 'f';
        expect(isDigit || isHexLower).toBe(true);
      }
    }
    expect([...DB_TARGET_BY_ENDPOINT_HASH.values()].sort()).toEqual([
      'prod_pg17',
      'prod_pg18',
      'staging',
    ]);
  });

  it('labels local, unset and unparseable values', async () => {
    const { classifyDbTarget } = await import('../lib/audit-self-test-report');
    expect(classifyDbTarget({})).toBe('unset');
    expect(classifyDbTarget({ POSTGRES_URL: '' })).toBe('unset');
    expect(classifyDbTarget({ POSTGRES_URL: 'postgres://u:p@localhost:5432/db' })).toBe('local');
    expect(classifyDbTarget({ POSTGRES_URL: 'postgres://u:p@127.0.0.1/db' })).toBe('local');
    expect(classifyDbTarget({ POSTGRES_URL: 'not a url' })).toBe('other');
    // POSTGRES_URL wins over DATABASE_URL, as in the db client env fallback.
    expect(
      classifyDbTarget(
        {
          POSTGRES_URL: 'postgres://u:p@localhost/db',
          DATABASE_URL: FAKE_PG17_URL,
        },
        TEST_DB_TARGETS,
      ),
    ).toBe('local');
  });
});

describe('classifyAuditSelfTestFailure', () => {
  it('validates the SQLSTATE without a pattern and falls back to none', async () => {
    const { classifyAuditSelfTestFailure, isSqlState } = await import(
      '../lib/audit-self-test-report'
    );
    expect(isSqlState('42883')).toBe(true);
    expect(isSqlState('08P01')).toBe(true);
    for (const bad of ['42p01', '4288', '428833', '42 83', '4288\n', 42883, undefined, null]) {
      expect(isSqlState(bad)).toBe(false);
    }
    expect(classifyAuditSelfTestFailure(writeFailure('42p01')).sqlstate).toBe('none');
    expect(classifyAuditSelfTestFailure(writeFailure('ECONNRESET')).sqlstate).toBe('none');
    // EPIPE is a Node error code that has the SQLSTATE shape. It is not a SQLSTATE.
    expect(classifyAuditSelfTestFailure(writeFailure('EPIPE'))).toMatchObject({
      sqlstate: 'none',
      reason: 'connection',
    });
    expect(classifyAuditSelfTestFailure(writeFailure('ETIMEDOUT'))).toMatchObject({
      sqlstate: 'none',
      reason: 'timeout',
    });
    expect(classifyAuditSelfTestFailure(writeFailure('08006'))).toMatchObject({
      sqlstate: '08006',
      reason: 'connection',
    });
  });

  it('classifies into the closed reason list and names the stage', async () => {
    const { classifyAuditSelfTestFailure } = await import('../lib/audit-self-test-report');
    const reasons = new Set([
      'function_resolution',
      'permission',
      'constraint',
      'connection',
      'timeout',
      'seq_allocation',
      'readback_missing',
      'other',
    ]);
    expect(classifyAuditSelfTestFailure(writeFailure('42501')).reason).toBe('permission');
    expect(classifyAuditSelfTestFailure(writeFailure('23514')).reason).toBe('constraint');
    expect(classifyAuditSelfTestFailure(writeFailure('57014')).reason).toBe('timeout');
    expect(classifyAuditSelfTestFailure(writeFailure('ECONNRESET')).reason).toBe('connection');
    expect(classifyAuditSelfTestFailure(writeFailure('XX000')).reason).toBe('other');

    const alloc = new AuditWriteError(
      {
        id: 'e',
        timestamp: '2026-01-01T00:00:00.000Z',
        type: 'security.audit_self_test',
        severity: 'low',
        actor: { id: 'a', type: 'system' },
        action: 'x',
        result: 'success',
      },
      new Error('DrizzleAuditStore: failed to allocate audit_log seq via nextval.'),
    );
    expect(classifyAuditSelfTestFailure(alloc).reason).toBe('seq_allocation');

    const readback = classifyAuditSelfTestFailure(
      new Error(
        'AUDIT STORAGE SELF-TEST FAILED: wrote a synthetic audit event but could not read it back.',
      ),
    );
    expect(readback).toMatchObject({
      stage: 'readback',
      sqlstate: 'none',
      reason: 'readback_missing',
    });
    for (const error of [writeFailure(), alloc, 'text', undefined, readback]) {
      expect(reasons.has(classifyAuditSelfTestFailure(error).reason)).toBe(true);
    }
  });

  it('stays bounded on a cyclic cause chain', async () => {
    const { classifyAuditSelfTestFailure } = await import('../lib/audit-self-test-report');
    const first: Error & { cause?: unknown } = new Error('a');
    const second = new Error('b', { cause: first });
    first.cause = second;
    expect(classifyAuditSelfTestFailure(first).sqlstate).toBe('none');
  });

  it('classifies a socket error reached through sourceError as connection, not seq_allocation', async () => {
    const { classifyAuditSelfTestFailure } = await import('../lib/audit-self-test-report');
    const { isTransientDbConnectError } = await import('../lib/audit-self-test-boot');
    const makeEvent = () => ({
      id: EVENT_ID,
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'security.audit_self_test' as const,
      severity: 'low' as const,
      actor: { id: ACTOR_ID, type: 'system' as const },
      action: 'audit-storage-self-test',
      result: 'success' as const,
    });

    const fetchError = new TypeError('fetch failed');
    (fetchError as TypeError & { cause?: unknown }).cause = Object.assign(
      new Error('other side closed'),
      { code: 'UND_ERR_SOCKET' },
    );
    const neonError = Object.assign(
      new Error(`Error connecting to database: ${String(fetchError)}`),
      { sourceError: fetchError },
    );
    const wrappedSeq = new Error(
      `DrizzleAuditStore: failed to allocate audit_log seq via nextval. ${neonError.message}`,
      { cause: neonError },
    );
    const err = new AuditWriteError(makeEvent(), wrappedSeq);

    expect(isTransientDbConnectError(err)).toBe(true);
    expect(classifyAuditSelfTestFailure(err)).toEqual({
      check: 'audit_self_test',
      stage: 'write',
      sqlstate: 'none',
      reason: 'connection',
    });

    // Plain sourceError carrying UND_ERR_SOCKET without "fetch failed" text.
    const socketOnly = new AuditWriteError(
      makeEvent(),
      new Error('DrizzleAuditStore: failed to allocate audit_log seq via nextval.', {
        cause: Object.assign(new Error('driver failure'), {
          sourceError: { code: 'UND_ERR_SOCKET' },
        }),
      }),
    );
    expect(isTransientDbConnectError(socketOnly)).toBe(true);
    expect(classifyAuditSelfTestFailure(socketOnly)).toMatchObject({
      stage: 'write',
      sqlstate: 'none',
      reason: 'connection',
    });

    // Message-only "fetch failed" inside a seq allocation wrapper.
    const fetchOnly = new AuditWriteError(
      makeEvent(),
      new Error(
        'DrizzleAuditStore: failed to allocate audit_log seq via nextval. TypeError: fetch failed',
      ),
    );
    expect(isTransientDbConnectError(fetchOnly)).toBe(true);
    expect(classifyAuditSelfTestFailure(fetchOnly).reason).toBe('connection');

    // Timeout reached through sourceError classifies as timeout.
    const timeoutErr = new AuditWriteError(
      makeEvent(),
      Object.assign(new Error('driver timeout'), {
        sourceError: { code: 'UND_ERR_HEADERS_TIMEOUT' },
      }),
    );
    expect(isTransientDbConnectError(timeoutErr)).toBe(true);
    expect(classifyAuditSelfTestFailure(timeoutErr)).toMatchObject({
      sqlstate: 'none',
      reason: 'timeout',
    });

    // Real SQL errors stay separate even when wrapped with "fetch failed" or seq text.
    const sqlWrapped = new AuditWriteError(
      makeEvent(),
      new Error('DrizzleAuditStore: failed to allocate audit_log seq via nextval. fetch failed', {
        cause: Object.assign(new Error('function generate_series(integer, text) does not exist'), {
          code: '42883',
        }),
      }),
    );
    expect(isTransientDbConnectError(sqlWrapped)).toBe(false);
    expect(classifyAuditSelfTestFailure(sqlWrapped)).toMatchObject({
      sqlstate: '42883',
      reason: 'function_resolution',
    });

    const constraintViaSourceError = new AuditWriteError(
      makeEvent(),
      Object.assign(new Error('fetch failed wrapper'), {
        sourceError: { code: '23505' },
      }),
    );
    expect(isTransientDbConnectError(constraintViaSourceError)).toBe(false);
    expect(classifyAuditSelfTestFailure(constraintViaSourceError)).toMatchObject({
      sqlstate: '23505',
      reason: 'constraint',
    });

    // Real sequence failure without connection errors stays seq_allocation.
    const realSeq = new AuditWriteError(
      makeEvent(),
      new Error('DrizzleAuditStore: failed to allocate audit_log seq via nextval.'),
    );
    expect(isTransientDbConnectError(realSeq)).toBe(false);
    expect(classifyAuditSelfTestFailure(realSeq).reason).toBe('seq_allocation');
  });
});

describe('admin Sentry beforeSend for the audit self-test event (GAP-338)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('strips request, user, breadcrumbs and extra data, and keeps the tags', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { sentryConfig } = await import('../lib/config/sentry');
    const event = {
      message: 'admin_audit_self_test_failed',
      fingerprint: ['admin-audit-self-test-failed'],
      tags: {
        check: 'audit_self_test',
        stage: 'write',
        sqlstate: '42883',
        reason: 'function_resolution',
      },
      request: { url: 'https://admin.example/login?email=a@b.c', headers: { cookie: 'x' } },
      user: { id: ACTOR_ID, ip_address: '203.0.113.7', email: 'a@b.c' },
      breadcrumbs: [{ message: 'INSERT INTO audit_log' }],
      extra: { secret: 'x' },
      server_name: 'ip-10-0-0-1',
      contexts: {
        runtime: { name: 'node' },
        trace: { trace_id: 'abc' },
        custom_scope_context: { actor: ACTOR_ID },
      },
    };
    const out = sentryConfig.beforeSend?.(event as never, {}) as unknown as typeof event;
    expect(out.request).toBeUndefined();
    expect(out.user).toBeUndefined();
    expect(out.breadcrumbs).toBeUndefined();
    expect(out.extra).toBeUndefined();
    expect(out.server_name).toBeUndefined();
    expect(out.contexts).toEqual({ runtime: { name: 'node' }, trace: { trace_id: 'abc' } });
    expect(JSON.stringify(out)).not.toContain(ACTOR_ID);
    expect(out.tags.sqlstate).toBe('42883');
    expect(out.message).toBe('admin_audit_self_test_failed');
  });

  it('leaves other events on the existing path', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { sentryConfig } = await import('../lib/config/sentry');
    const event = { message: 'other', user: { id: 'u1' }, request: { cookies: { a: 'b' } } };
    const out = sentryConfig.beforeSend?.(event as never, {}) as unknown as typeof event;
    expect(out.user).toEqual({ id: 'u1' });
    expect((out.request as { cookies?: unknown }).cookies).toBeUndefined();
  });
});
