/**
 * GAP-338 follow-up: the serverless admin audit self-test is awaited during
 * boot (bounded by a budget), retried once on a transient database connect
 * error, and logs only a safe cause_code when it still fails.
 *
 * Fabricated hosts, endpoint ids and credentials only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const assertAuditStorageEnv = vi.fn();
const installAuditStorage = vi.fn();
const auditStorageSelfTest = vi.fn(async (): Promise<void> => undefined);

vi.mock('@revealui/auth/audit-storage', () => ({
  assertAuditStorageEnv: (...args: unknown[]) => assertAuditStorageEnv(...args),
  installAuditStorage: (...args: unknown[]) => installAuditStorage(...args),
  auditStorageSelfTest: () => auditStorageSelfTest(),
}));

const messages: unknown[][] = [];
const flush = vi.fn(async (_timeout?: number) => true);

vi.mock('@sentry/nextjs', () => ({
  withScope: (callback: (scope: unknown) => void) => {
    callback({
      setTag: () => undefined,
      setLevel: () => undefined,
      setFingerprint: () => undefined,
    });
  },
  captureMessage: (...args: unknown[]) => {
    messages.push(args);
  },
  captureException: () => undefined,
  flush: (timeout?: number) => flush(timeout),
}));

/** Same shape as @revealui/security's AuditWriteError. */
class AuditWriteError extends Error {
  constructor(
    public readonly cause: unknown,
    public readonly event?: { id: string; actor?: { id: string; type: 'system' | 'user' | 'api' } },
  ) {
    super(
      `Audit write failed for event ${event?.id ?? 'test-event'}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'AuditWriteError';
  }
}

const FAKE_URL =
  'postgresql://owner:db-password@ep-test-alpha-00000001-pooler.c-3.us-east-1.aws.neon.tech/neondb?sslmode=require';

/** Neon HTTP driver shape: NeonDbError "Error connecting to database: ..." with sourceError. */
function neonConnectFailure(code?: string, sourceMessage = 'fetch failed'): AuditWriteError {
  const fetchError = new TypeError(sourceMessage);
  if (code) {
    (fetchError as TypeError & { cause?: unknown }).cause = Object.assign(
      new Error('other side closed'),
      { code },
    );
  }
  const neonError = Object.assign(
    new Error(`Error connecting to database: ${String(fetchError)}`),
    {
      sourceError: fetchError,
    },
  );
  const storeError = new Error(
    `DrizzleAuditStore: failed to allocate audit_log seq via nextval. ${neonError.message}`,
    { cause: neonError },
  );
  return new AuditWriteError(storeError);
}

function sqlFailure(): AuditWriteError {
  const driver = Object.assign(
    new Error('function generate_series(integer, text) does not exist'),
    {
      code: '42883',
    },
  );
  return new AuditWriteError(new Error('Failed query: SELECT nextval(...)', { cause: driver }));
}

function stderrText(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((c: unknown[]) => String(c[0])).join('');
}

describe('serverless admin audit self-test boot (GAP-338 follow-up)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    messages.length = 0;
    flush.mockResolvedValue(true);
    auditStorageSelfTest.mockResolvedValue(undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__process-exit-called__');
    }) as never);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('RUNTIME_INIT', '');
    vi.stubEnv('POSTGRES_URL', FAKE_URL);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('bounded await: boot waits for the self-test to settle before register returns', async () => {
    let finish: () => void = () => undefined;
    auditStorageSelfTest.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { installAdminAuditStorage } = await import('../instrumentation-node');
    let settled = false;
    const boot = installAdminAuditStorage().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    finish();
    await boot;
    expect(settled).toBe(true);
    expect(messages).toHaveLength(0);
  });

  it('bounded await: warns at 10 s soft budget and stops at hard ceiling if the DB never settles', async () => {
    vi.useFakeTimers();
    auditStorageSelfTest.mockImplementationOnce(() => new Promise<void>(() => undefined));
    const {
      runServerlessAuditSelfTest,
      SERVERLESS_SELF_TEST_BOOT_BUDGET_MS,
      SERVERLESS_SELF_TEST_HARD_TIMEOUT_MS,
    } = await import('../lib/audit-self-test-boot');
    const lines: string[] = [];
    let outcome: string | undefined;
    const run = runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure: async () => undefined,
      write: (line) => lines.push(line),
    }).then((o) => {
      outcome = o;
    });

    // At the 10 s soft budget, boot warns and keeps waiting so a slow cold start finishes.
    await vi.advanceTimersByTimeAsync(SERVERLESS_SELF_TEST_BOOT_BUDGET_MS);
    expect(outcome).toBeUndefined();
    expect(lines.join('')).toContain('boot budget');
    expect(lines.join('')).toContain('continuing bounded wait');

    // A database that never answers still cannot hang boot past the hard ceiling.
    await vi.advanceTimersByTimeAsync(
      SERVERLESS_SELF_TEST_HARD_TIMEOUT_MS - SERVERLESS_SELF_TEST_BOOT_BUDGET_MS - 1,
    );
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(outcome).toBe('budget_elapsed');
    expect(lines.join('')).toContain('hard ceiling');
  });

  it('transient connect error: retries exactly once and succeeds without logging or Sentry', async () => {
    auditStorageSelfTest
      .mockRejectedValueOnce(neonConnectFailure('UND_ERR_SOCKET'))
      .mockResolvedValueOnce(undefined);
    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    const sleep = vi.fn(async (_ms: number) => undefined);
    const reportFailure = vi.fn(async (_err: unknown) => undefined);
    const lines: string[] = [];

    const outcome = await runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      sleep,
      retryDelayMs: 400,
      write: (line) => lines.push(line),
    });

    expect(outcome).toBe('passed');
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(400);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(lines).toHaveLength(0);
  });

  it('transient connect error through the boot hook: retry succeeds, nothing reported', async () => {
    auditStorageSelfTest
      .mockRejectedValueOnce(neonConnectFailure())
      .mockResolvedValueOnce(undefined);
    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();

    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);
    expect(messages).toHaveLength(0);
    expect(stderrText(stderrSpy)).not.toContain('SELF-TEST FAILED');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('persistent transient failure: two attempts only, logs a safe cause_code, reports to Sentry', async () => {
    auditStorageSelfTest.mockRejectedValue(neonConnectFailure('UND_ERR_SOCKET'));
    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();

    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);
    const written = stderrText(stderrSpy);
    expect(written).toContain('SELF-TEST FAILED');
    expect(written).toContain('attempts: 2');
    expect(written).toContain('cause_code: UND_ERR_SOCKET');
    expect(messages).toEqual([['admin_audit_self_test_failed']]);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('non-transient error: does not retry, logs and reports once', async () => {
    auditStorageSelfTest.mockRejectedValue(sqlFailure());
    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();

    expect(auditStorageSelfTest).toHaveBeenCalledTimes(1);
    const written = stderrText(stderrSpy);
    expect(written).toContain('attempts: 1');
    expect(written).toContain('cause_code: 42883');
    expect(messages).toHaveLength(1);
  });

  it('a statement SQLSTATE is never retried even if a wrapper mentions the network', async () => {
    const { isTransientDbConnectError } = await import('../lib/audit-self-test-boot');
    const driver = Object.assign(new Error('duplicate key'), { code: '23505' });
    const wrapped = new Error('fetch failed wrapper', { cause: driver });
    expect(isTransientDbConnectError(wrapped)).toBe(false);
  });

  it('classifies the production shape "Error connecting to database: TypeError: fetch failed" as transient', async () => {
    const { isTransientDbConnectError } = await import('../lib/audit-self-test-boot');
    expect(isTransientDbConnectError(neonConnectFailure())).toBe(true);
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', '08006', '57P01']) {
      expect(isTransientDbConnectError(Object.assign(new Error('x'), { code }))).toBe(true);
    }
    expect(isTransientDbConnectError(new Error('round trip failed'))).toBe(false);
    const cyclic: { cause?: unknown } = new Error('loop');
    cyclic.cause = cyclic;
    expect(isTransientDbConnectError(cyclic)).toBe(false);
  });

  it('never logs URLs, hosts or credentials through cause_code', async () => {
    const leaky = neonConnectFailure(
      undefined,
      `fetch failed for ${FAKE_URL} password=db-password`,
    );
    // A code field that is not a known code must not be echoed either.
    const neon = ((leaky.cause as Error).cause as Error & { sourceError: Error }).sourceError;
    (neon as Error & { code?: string }).code = 'ep-test-alpha-00000001.neon.tech';
    (leaky as Error & { code?: string }).code = FAKE_URL;
    auditStorageSelfTest.mockRejectedValue(leaky);

    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();

    const written = stderrText(stderrSpy);
    const causeCode = /cause_code: (\S+)/.exec(written)?.[1];
    expect(causeCode).toBe('none');
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);

    const { extractSafeDbCauseCode } = await import('../lib/audit-self-test-boot');
    expect(extractSafeDbCauseCode({ code: 'postgresql://owner:pw@host/db' })).toBe('none');
    expect(extractSafeDbCauseCode({ sourceError: { code: 'db-password' } })).toBe('none');
    expect(extractSafeDbCauseCode(neonConnectFailure('ECONNRESET'))).toBe('ECONNRESET');
    expect(extractSafeDbCauseCode({ sourceError: { cause: { code: 'ETIMEDOUT' } } })).toBe(
      'ETIMEDOUT',
    );
  });

  it('never throws out of boot when the self-test and the report both fail', async () => {
    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    await expect(
      runServerlessAuditSelfTest({
        selfTest: async () => {
          throw sqlFailure();
        },
        reportFailure: async () => {
          throw new Error('sentry down');
        },
        write: () => {
          throw new Error('stderr closed');
        },
      }),
    ).resolves.toBe('failed');
  });

  it('forge boot is unchanged: no retry and a failure still refuses to serve', async () => {
    vi.stubEnv('RUNTIME_INIT', 'true');
    auditStorageSelfTest.mockRejectedValue(neonConnectFailure('UND_ERR_SOCKET'));
    const { installAdminAuditStorage } = await import('../instrumentation-node');
    await installAdminAuditStorage();

    expect(auditStorageSelfTest).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('real boot path: keeps self-test and Sentry report awaited past 10 s budget without waitUntil', async () => {
    vi.useFakeTimers();
    const requestContextSymbol = Symbol.for('@vercel/request-context');
    const previous = (globalThis as Record<symbol, unknown>)[requestContextSymbol];
    delete (globalThis as Record<symbol, unknown>)[requestContextSymbol];

    try {
      let rejectSelfTest: (err: unknown) => void = () => undefined;
      let finishFlush: () => void = () => undefined;
      auditStorageSelfTest.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSelfTest = reject;
          }),
      );
      flush.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            finishFlush = () => resolve(true);
          }),
      );

      const { installAdminAuditStorage } = await import('../instrumentation-node');
      const { getInFlightServerlessAuditSelfTest, SERVERLESS_SELF_TEST_BOOT_BUDGET_MS } =
        await import('../lib/audit-self-test-boot');

      let bootSettled = false;
      const boot = installAdminAuditStorage().then(() => {
        bootSettled = true;
      });

      // Past the 10 s soft budget with NO request-context waitUntil, boot must
      // keep awaiting so the runtime cannot suspend mid-flight.
      await vi.advanceTimersByTimeAsync(SERVERLESS_SELF_TEST_BOOT_BUDGET_MS);
      expect(bootSettled).toBe(false);
      expect(getInFlightServerlessAuditSelfTest()).toBeDefined();
      expect(stderrText(stderrSpy)).toContain('10000 ms boot budget');
      expect(stderrText(stderrSpy)).toContain('no runtime waitUntil available');
      expect(stderrText(stderrSpy)).toContain('continuing bounded wait');

      // Fail at 12 s while keeping Sentry flush pending; boot must not return
      // until the Sentry report finishes flushing.
      await vi.advanceTimersByTimeAsync(2_000);
      rejectSelfTest(sqlFailure());
      await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
      expect(bootSettled).toBe(false);
      expect(stderrText(stderrSpy)).toContain('SELF-TEST FAILED');
      expect(stderrText(stderrSpy)).toContain('cause_code: 42883');

      finishFlush();
      await boot;
      expect(bootSettled).toBe(true);
      expect(getInFlightServerlessAuditSelfTest()).toBeUndefined();
      expect(messages).toEqual([['admin_audit_self_test_failed']]);
      expect(flush).toHaveBeenCalledWith(2000);
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      if (previous !== undefined) {
        (globalThis as Record<symbol, unknown>)[requestContextSymbol] = previous;
      }
    }
  });

  it('hard ceiling report grace: finishes in-flight Sentry report when failure happens just before 30 s', async () => {
    vi.useFakeTimers();
    let rejectSelfTest: (err: unknown) => void = () => undefined;
    let finishReport: () => void = () => undefined;
    auditStorageSelfTest.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSelfTest = reject;
        }),
    );
    const reportFailure = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishReport = resolve;
        }),
    );
    const { runServerlessAuditSelfTest, SERVERLESS_SELF_TEST_HARD_TIMEOUT_MS } = await import(
      '../lib/audit-self-test-boot'
    );
    const lines: string[] = [];
    let outcome: string | undefined;
    const run = runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      write: (line) => lines.push(line),
    }).then((o) => {
      outcome = o;
    });

    await vi.advanceTimersByTimeAsync(SERVERLESS_SELF_TEST_HARD_TIMEOUT_MS - 500);
    rejectSelfTest(sqlFailure());
    await vi.waitFor(() => expect(reportFailure).toHaveBeenCalledTimes(1));

    // Crossing the 30 s hard ceiling while reportFailure is already running
    // waits through the report grace so Sentry flush completes.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome).toBeUndefined();

    finishReport();
    await run;
    expect(outcome).toBe('failed');
    expect(lines.join('')).toContain('SELF-TEST FAILED');
  });

  it('belt-and-suspenders: attaches waitUntil at 10 s when present while still awaiting to hard ceiling', async () => {
    vi.useFakeTimers();
    const requestContextSymbol = Symbol.for('@vercel/request-context');
    const previous = (globalThis as Record<symbol, unknown>)[requestContextSymbol];
    const waitUntil = vi.fn();
    (globalThis as Record<symbol, unknown>)[requestContextSymbol] = {
      get: () => ({ waitUntil }),
    };

    try {
      let rejectSelfTest: (err: unknown) => void = () => undefined;
      auditStorageSelfTest.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSelfTest = reject;
          }),
      );
      const { runServerlessAuditSelfTest, SERVERLESS_SELF_TEST_BOOT_BUDGET_MS } = await import(
        '../lib/audit-self-test-boot'
      );
      const reportFailure = vi.fn(async () => undefined);
      const lines: string[] = [];
      let outcome: string | undefined;

      const bootPromise = runServerlessAuditSelfTest({
        selfTest: () => auditStorageSelfTest(),
        reportFailure,
        write: (line) => lines.push(line),
      }).then((o) => {
        outcome = o;
      });

      await vi.advanceTimersByTimeAsync(SERVERLESS_SELF_TEST_BOOT_BUDGET_MS);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(lines.join('')).toContain('keepAlive attached');
      // Still directly awaited even though waitUntil was present.
      expect(outcome).toBeUndefined();

      const attached = waitUntil.mock.calls[0]?.[0] as Promise<unknown>;
      rejectSelfTest(sqlFailure());
      await bootPromise;
      await expect(attached).resolves.toBe('failed');
      expect(outcome).toBe('failed');
      expect(reportFailure).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) {
        delete (globalThis as Record<symbol, unknown>)[requestContextSymbol];
      } else {
        (globalThis as Record<symbol, unknown>)[requestContextSymbol] = previous;
      }
    }
  });

  it('dropped connection where insert landed: treats write as stored without retry or Sentry report', async () => {
    const inner = neonConnectFailure('UND_ERR_SOCKET');
    const landedError = new AuditWriteError(inner.cause, {
      id: 'evt-landed-1',
      actor: { id: '__audit-self-test__:marker-1', type: 'system' },
    });
    auditStorageSelfTest.mockRejectedValueOnce(landedError);

    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    const confirmStored = vi.fn(async () => true);
    const onConfirmedStored = vi.fn(async () => undefined);
    const reportFailure = vi.fn(async () => undefined);
    const sleep = vi.fn(async () => undefined);
    const lines: string[] = [];

    const outcome = await runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      confirmStored,
      onConfirmedStored,
      sleep,
      write: (line) => lines.push(line),
    });

    expect(outcome).toBe('passed');
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(1);
    expect(confirmStored).toHaveBeenCalledTimes(1);
    expect(confirmStored).toHaveBeenCalledWith({
      id: 'evt-landed-1',
      actorId: '__audit-self-test__:marker-1',
    });
    expect(onConfirmedStored).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(reportFailure).not.toHaveBeenCalled();
    expect(lines.join('')).not.toContain('SELF-TEST FAILED');
    expect(lines.join('')).toContain('confirmed stored');
    expect(lines.join('')).toContain('cause_code: UND_ERR_SOCKET');
  });

  it('dropped connection not stored on attempt 1: retries once, reports if attempt 2 also not stored', async () => {
    const err1 = new AuditWriteError(neonConnectFailure('UND_ERR_SOCKET').cause, {
      id: 'evt-missing-1',
      actor: { id: '__audit-self-test__:marker-1', type: 'system' },
    });
    const err2 = new AuditWriteError(neonConnectFailure('UND_ERR_SOCKET').cause, {
      id: 'evt-missing-2',
      actor: { id: '__audit-self-test__:marker-2', type: 'system' },
    });
    auditStorageSelfTest.mockRejectedValueOnce(err1).mockRejectedValueOnce(err2);

    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    const confirmStored = vi.fn(async () => false);
    const onConfirmedStored = vi.fn(async () => undefined);
    const reportFailure = vi.fn(async () => undefined);
    const sleep = vi.fn(async () => undefined);
    const lines: string[] = [];

    const outcome = await runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      confirmStored,
      onConfirmedStored,
      sleep,
      retryDelayMs: 400,
      write: (line) => lines.push(line),
    });

    expect(outcome).toBe('failed');
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);
    expect(confirmStored).toHaveBeenCalledTimes(2);
    expect(confirmStored).toHaveBeenNthCalledWith(1, {
      id: 'evt-missing-1',
      actorId: '__audit-self-test__:marker-1',
    });
    expect(confirmStored).toHaveBeenNthCalledWith(2, {
      id: 'evt-missing-2',
      actorId: '__audit-self-test__:marker-2',
    });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(onConfirmedStored).not.toHaveBeenCalled();
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(lines.join('')).toContain('attempts: 2');
    expect(lines.join('')).toContain('cause_code: UND_ERR_SOCKET');
  });

  it('dropped connection where attempt 2 landed despite client error: treats write as stored', async () => {
    const err1 = new AuditWriteError(neonConnectFailure('UND_ERR_SOCKET').cause, {
      id: 'evt-retry-1',
      actor: { id: '__audit-self-test__:marker-1', type: 'system' },
    });
    const err2 = new AuditWriteError(neonConnectFailure('UND_ERR_SOCKET').cause, {
      id: 'evt-retry-2',
      actor: { id: '__audit-self-test__:marker-2', type: 'system' },
    });
    auditStorageSelfTest.mockRejectedValueOnce(err1).mockRejectedValueOnce(err2);

    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    const confirmStored = vi.fn(async ({ id }: { id: string }) => id === 'evt-retry-2');
    const onConfirmedStored = vi.fn(async () => undefined);
    const reportFailure = vi.fn(async () => undefined);
    const sleep = vi.fn(async () => undefined);
    const lines: string[] = [];

    const outcome = await runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      confirmStored,
      onConfirmedStored,
      sleep,
      write: (line) => lines.push(line),
    });

    expect(outcome).toBe('passed');
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);
    expect(onConfirmedStored).toHaveBeenCalledTimes(1);
    expect(reportFailure).not.toHaveBeenCalled();
    expect(lines.join('')).not.toContain('SELF-TEST FAILED');
    expect(lines.join('')).toContain('attempts: 2');
    expect(lines.join('')).toContain('confirmed stored');
  });

  it('confirmStored lookup error falls back to retrying once without throwing', async () => {
    const err1 = new AuditWriteError(neonConnectFailure('UND_ERR_SOCKET').cause, {
      id: 'evt-lookup-err-1',
      actor: { id: '__audit-self-test__:marker-1', type: 'system' },
    });
    auditStorageSelfTest.mockRejectedValueOnce(err1).mockResolvedValueOnce(undefined);

    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    const confirmStored = vi.fn(async () => {
      throw new Error('lookup failed');
    });
    const reportFailure = vi.fn(async () => undefined);
    const sleep = vi.fn(async () => undefined);

    const outcome = await runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      confirmStored,
      sleep,
    });

    expect(outcome).toBe('passed');
    expect(auditStorageSelfTest).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it('non-transient SQL failure skips confirmStored and still reports once', async () => {
    auditStorageSelfTest.mockRejectedValueOnce(sqlFailure());

    const { runServerlessAuditSelfTest } = await import('../lib/audit-self-test-boot');
    const confirmStored = vi.fn(async () => true);
    const reportFailure = vi.fn(async () => undefined);

    const outcome = await runServerlessAuditSelfTest({
      selfTest: () => auditStorageSelfTest(),
      reportFailure,
      confirmStored,
    });

    expect(outcome).toBe('failed');
    expect(confirmStored).not.toHaveBeenCalled();
    expect(reportFailure).toHaveBeenCalledTimes(1);
  });
});
