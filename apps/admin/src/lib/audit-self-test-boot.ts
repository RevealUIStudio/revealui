/**
 * GAP-338 follow-up: keep the serverless admin audit self-test alive until it
 * finishes, reconcile a dropped connection against audit_log before retrying,
 * retry it once on a transient database connect error, and log only a safe
 * cause code when it still fails.
 *
 * Why: on Vercel the serverless self-test used to run fire-and-forget. When the
 * instance was suspended right after a fast response, the in-flight Neon HTTP
 * request was cut off, and the failure ("Error connecting to database:
 * TypeError: fetch failed") was only flushed on a later wake. Awaiting the
 * self-test inside register() keeps the instance busy until it settles, so the
 * round trip and the Sentry report finish before the response can end.
 *
 * - waitUntil from @vercel/functions is not a dependency of apps/admin, and
 *   next/server after() throws outside a request scope. Live production logs
 *   and Next.js 16.5.2 source show instrumentation.register() runs during
 *   NextServer.prepareImpl() / instance pre-warming with no guaranteed request
 *   context, so Symbol.for('@vercel/request-context') waitUntil cannot be
 *   relied on to prevent a suspend at 10 s. After the 10 s soft boot budget,
 *   this module logs a warning, attaches runtime waitUntil if present as
 *   defense-in-depth, and keeps directly awaiting the full work promise
 *   (self-test, reconcile, retry, stderr log, and Sentry report) up to a 30 s
 *   hard ceiling (plus 3 s grace if Sentry reporting is already in flight).
 *   Boot stays strictly bounded and non-fatal.
 * - One retry, only for transient connect errors. Before retrying a transient
 *   AuditWriteError, the caller can look up err.event.id in audit_log: if the
 *   INSERT landed before the reply dropped, the write is treated as stored and
 *   is never retried or reported as lost.
 * - Classification (walkErrorFrames + classifyTransientDbError) is exported as
 *   the single source of truth shared with audit-self-test-report.ts so Sentry
 *   tags and retry decisions stay aligned. It mirrors apps/server/src/jobs/
 *   audit-anchor-db-retry.ts (which apps/admin must not import) and follows
 *   the Neon driver's sourceError link, where the fetch TypeError hangs.
 * - The logged cause_code is a closed list of error codes. Messages, URLs,
 *   hosts and credentials are never copied into it.
 */

const MAX_CAUSE_DEPTH = 8;

/** Soft boot budget: after this, warn, attach waitUntil if present, and keep awaiting. */
export const SERVERLESS_SELF_TEST_BOOT_BUDGET_MS = 10_000;
/**
 * Hard ceiling for the direct boot await (well under revealui-admin's 300 s
 * Vercel functionDefaultTimeout). Prevents a suspend from cutting off the
 * self-test or its Sentry report past the 10 s soft budget when no request
 * waitUntil is available, while keeping a hung database from hanging boot.
 */
export const SERVERLESS_SELF_TEST_HARD_TIMEOUT_MS = 30_000;
/** Extra bounded wait when reportFailure is already in flight (> 2 s Sentry flush). */
export const SERVERLESS_SELF_TEST_REPORT_GRACE_MS = 3_000;
/** Backoff before the single retry. */
export const SERVERLESS_SELF_TEST_RETRY_DELAY_MS = 400;

const REQUEST_CONTEXT_SYMBOL = Symbol.for('@vercel/request-context');
const IN_FLIGHT_SELF_TEST_KEY = Symbol.for('revealui.admin.audit-self-test-in-flight');

/** Transient Node/undici socket and connection error codes (retryable). */
export const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ECONNABORTED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
]);

/** Transient Node/undici timeout error codes (retryable). */
export const TIMEOUT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** Transient Postgres SQLSTATE codes (retryable; preserved as sqlstate tags). */
export const TRANSIENT_DB_SQLSTATES: ReadonlySet<string> = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

// Mirrors TRANSIENT_CODES in apps/server/src/jobs/audit-anchor-db-retry.ts.
const TRANSIENT_CODES = new Set([
  ...CONNECTION_ERROR_CODES,
  ...TIMEOUT_ERROR_CODES,
  ...TRANSIENT_DB_SQLSTATES,
]);

// Mirrors TRANSIENT_MESSAGE_SNIPPETS in the same server module, split into
// timeout vs connection so Sentry reasons match retry behavior.
const TIMEOUT_MESSAGE_SNIPPETS = ['Connect Timeout Error', 'ETIMEDOUT'] as const;

const CONNECTION_MESSAGE_SNIPPETS = [
  'fetch failed',
  'Error connecting to database',
  'socket hang up',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'the database system is starting up',
  'Connection terminated unexpectedly',
  'Client network socket disconnected',
] as const;

const NON_RETRYABLE_SQLSTATE_PREFIXES = ['22', '23', '42', '3D', '3F'] as const;

/**
 * Codes that may be logged as cause_code. A closed list, so a code field that
 * carries anything else (a URL, a host, a credential) is never logged.
 */
const LOGGABLE_CAUSE_CODES: ReadonlySet<string> = new Set([
  ...TRANSIENT_CODES,
  'ENOTFOUND',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
  'UND_ERR_ABORTED',
  'UND_ERR_REQ_RETRY',
  'EADDRNOTAVAIL',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ABORT_ERR',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

export type TransientDbErrorKind = 'connection' | 'timeout';

export function defaultSelfTestSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The error and everything reachable through .cause or .sourceError, breadth
 * first, bounded by depth and cycle-safe.
 */
export function walkErrorFrames(err: unknown): object[] {
  const frames: object[] = [];
  const seen = new Set<object>();
  let level: unknown[] = [err];
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && level.length > 0; depth += 1) {
    const next: unknown[] = [];
    for (const current of level) {
      if (!current || typeof current !== 'object' || seen.has(current)) continue;
      seen.add(current);
      frames.push(current);
      const rec = current as { cause?: unknown; sourceError?: unknown };
      next.push(rec.cause, rec.sourceError);
    }
    level = next;
  }
  return frames;
}

function readStringField(frame: object, key: string): string | undefined {
  if (!(key in frame)) return undefined;
  const value = (frame as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

export function readErrorFrameMessage(frame: object): string {
  if (frame instanceof Error) return frame.message;
  return readStringField(frame, 'message') ?? '';
}

function isSqlState(code: string): boolean {
  if (code.length !== 5) return false;
  for (const ch of code) {
    const upper = ch >= 'A' && ch <= 'Z';
    const digit = ch >= '0' && ch <= '9';
    if (!(upper || digit)) return false;
  }
  return true;
}

function isNonRetryableSqlState(code: string): boolean {
  if (!isSqlState(code)) return false;
  return NON_RETRYABLE_SQLSTATE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

/**
 * Classify a transient connect/fetch failure as 'timeout' or 'connection', or
 * undefined when the error is not transient. A statement error (SQLSTATE class
 * 22, 23, 42, 3D or 3F) anywhere on the chain returns undefined, even if a
 * wrapper mentions the network. Shared with audit-self-test-report.ts so the
 * failure label and retry rules never diverge.
 */
export function classifyTransientDbError(err: unknown): TransientDbErrorKind | undefined {
  const frames = walkErrorFrames(err);
  for (const frame of frames) {
    const code = readStringField(frame, 'code');
    if (code && isNonRetryableSqlState(code)) return undefined;
  }
  let foundConnection = false;
  for (const frame of frames) {
    const code = readStringField(frame, 'code');
    if (code && TIMEOUT_ERROR_CODES.has(code)) return 'timeout';
    if (code && (CONNECTION_ERROR_CODES.has(code) || TRANSIENT_DB_SQLSTATES.has(code))) {
      foundConnection = true;
    }
    const message = readErrorFrameMessage(frame);
    if (TIMEOUT_MESSAGE_SNIPPETS.some((snippet) => message.includes(snippet))) return 'timeout';
    if (CONNECTION_MESSAGE_SNIPPETS.some((snippet) => message.includes(snippet))) {
      foundConnection = true;
    }
  }
  return foundConnection ? 'connection' : undefined;
}

/**
 * True only for connect or fetch failures. A statement error (SQLSTATE class
 * 22, 23, 42, 3D or 3F) anywhere on the chain returns false, even if a wrapper
 * mentions the network. Same rules as the server helper, plus sourceError.
 */
export function isTransientDbConnectError(err: unknown): boolean {
  return classifyTransientDbError(err) !== undefined;
}

/**
 * The first error code on the chain (cause and sourceError) that is on the
 * closed loggable list or is a SQLSTATE, else 'none'. Never returns message
 * text, so URLs, hosts and credentials cannot reach the log through it.
 */
export function extractSafeDbCauseCode(err: unknown): string {
  for (const frame of walkErrorFrames(err)) {
    const code = readStringField(frame, 'code');
    if (!code) continue;
    if (LOGGABLE_CAUSE_CODES.has(code)) return code;
    if (isSqlState(code)) {
      return code;
    }
  }
  return 'none';
}

export interface SelfTestEventIdentity {
  id: string;
  actorId?: string;
}

/** Extract event id (and actor id when present) from an AuditWriteError-shaped error. */
export function extractSelfTestEventIdentity(err: unknown): SelfTestEventIdentity | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const event = (err as { event?: unknown }).event;
  if (!event || typeof event !== 'object') return undefined;
  const id = (event as { id?: unknown }).id;
  if (typeof id !== 'string' || id.length === 0) return undefined;
  const actor = (event as { actor?: unknown }).actor;
  const actorId =
    actor && typeof actor === 'object' && typeof (actor as { id?: unknown }).id === 'string'
      ? (actor as { id: string }).id
      : undefined;
  return { id, actorId };
}

interface SelfTestBootGlobal {
  [IN_FLIGHT_SELF_TEST_KEY]?: Promise<'passed' | 'failed'>;
}

const bootGlobal = globalThis as SelfTestBootGlobal;

/** The currently running serverless self-test promise, if any. */
export function getInFlightServerlessAuditSelfTest(): Promise<'passed' | 'failed'> | undefined {
  return bootGlobal[IN_FLIGHT_SELF_TEST_KEY];
}

/**
 * Default keep-alive hook: attach the promise to Vercel's runtime waitUntil on
 * Symbol.for('@vercel/request-context') when present (same symbol bridged in
 * apps/server/api/index.js). Returns true when waitUntil was invoked.
 */
export function defaultSelfTestKeepAlive(promise: Promise<unknown>): boolean {
  try {
    const holder = (globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT_SYMBOL] as
      | { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined }
      | undefined;
    const ctx = holder?.get?.();
    if (typeof ctx?.waitUntil === 'function') {
      ctx.waitUntil(promise);
      return true;
    }
  } catch {
    // No request context or waitUntil unavailable; never throw out of boot.
  }
  return false;
}

export interface ServerlessSelfTestOptions {
  /** Runs the self-test once. */
  selfTest: () => Promise<void>;
  /** Reports a final failure to Sentry. Must never throw. */
  reportFailure: (err: unknown) => Promise<void>;
  /**
   * Optional lookup after a dropped connection to confirm whether the event
   * landed in audit_log despite the client error. Must return true only when
   * that exact event id is confirmed present.
   */
  confirmStored?: (event: SelfTestEventIdentity) => Promise<boolean>;
  /**
   * Called when a dropped-connection write is confirmed stored in audit_log
   * (for example, to clear the process-wide self-test failure marker).
   */
  onConfirmedStored?: () => void | Promise<void>;
  /**
   * Keeps the full self-test + Sentry report promise alive if the boot budget
   * elapses before it settles. Defaults to Vercel's runtime waitUntil hook
   * when available on globalThis.
   */
  keepAlive?: (promise: Promise<unknown>) => boolean;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  budgetMs?: number;
  /** Hard ceiling for the direct await, including the soft budgetMs window. */
  hardTimeoutMs?: number;
  /** Extra bounded wait if reportFailure is already in flight at hardTimeoutMs. */
  reportGraceMs?: number;
  write?: (line: string) => void;
}

export type ServerlessSelfTestOutcome = 'passed' | 'failed' | 'budget_elapsed';

const FAILURE_PREFIX =
  '[GAP-338] ADMIN AUDIT SELF-TEST FAILED - admin audit emits may not be persisting: ';

async function confirmEventStoredAfterTransientError(
  err: unknown,
  attempts: number,
  opts: ServerlessSelfTestOptions,
  write: (line: string) => void,
): Promise<boolean> {
  if (!opts.confirmStored) return false;
  const identity = extractSelfTestEventIdentity(err);
  if (!identity) return false;
  let stored = false;
  try {
    stored = await opts.confirmStored(identity);
  } catch {
    return false;
  }
  if (!stored) return false;
  try {
    await opts.onConfirmedStored?.();
  } catch {
    // Clearing status is best effort; the row is confirmed stored.
  }
  try {
    write(
      `[GAP-338] admin audit self-test write confirmed stored in audit_log after dropped connection | attempts: ${attempts} | cause_code: ${extractSafeDbCauseCode(err)}\n`,
    );
  } catch {
    // Logging failure must not turn a stored write into a failed self-test.
  }
  return true;
}

interface SelfTestRunState {
  reporting: boolean;
}

async function runWithOneRetry(
  opts: ServerlessSelfTestOptions,
  state: SelfTestRunState,
): Promise<'passed' | 'failed'> {
  const write = opts.write ?? ((line: string) => void process.stderr.write(line));
  const sleep = opts.sleep ?? defaultSelfTestSleep;
  const retryDelayMs = opts.retryDelayMs ?? SERVERLESS_SELF_TEST_RETRY_DELAY_MS;

  let attempts = 1;
  try {
    await opts.selfTest();
    return 'passed';
  } catch (first) {
    if (!isTransientDbConnectError(first)) {
      await reportFinalFailure(first, attempts, opts, write, state);
      return 'failed';
    }
    if (await confirmEventStoredAfterTransientError(first, attempts, opts, write)) {
      return 'passed';
    }
  }

  await sleep(retryDelayMs);
  attempts = 2;
  try {
    await opts.selfTest();
    return 'passed';
  } catch (second) {
    if (
      isTransientDbConnectError(second) &&
      (await confirmEventStoredAfterTransientError(second, attempts, opts, write))
    ) {
      return 'passed';
    }
    await reportFinalFailure(second, attempts, opts, write, state);
    return 'failed';
  }
}

async function reportFinalFailure(
  err: unknown,
  attempts: number,
  opts: ServerlessSelfTestOptions,
  write: (line: string) => void,
  state: SelfTestRunState,
): Promise<void> {
  state.reporting = true;
  const message = err instanceof Error ? err.message : String(err);
  try {
    write(
      `${FAILURE_PREFIX}${message} | attempts: ${attempts} | cause_code: ${extractSafeDbCauseCode(err)}\n`,
    );
  } catch {
    // Logging must not stop the Sentry report.
  }
  try {
    await opts.reportFailure(err);
  } catch {
    // Reporting is best effort and never throws out of boot.
  }
}

function attachKeepAlive(
  promise: Promise<'passed' | 'failed'>,
  keepAlive: ServerlessSelfTestOptions['keepAlive'],
): boolean {
  try {
    if (keepAlive) {
      const result = keepAlive(promise);
      return result !== false;
    }
    return defaultSelfTestKeepAlive(promise);
  } catch {
    return false;
  }
}

function createDeadline(ms: number): { promise: Promise<'elapsed'>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<'elapsed'>((resolve) => {
    timer = setTimeout(() => resolve('elapsed'), ms);
  });
  return {
    promise,
    clear: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

/**
 * Await the serverless self-test (with dropped-connection lookup, one transient
 * retry, and its Sentry failure report).
 *
 * After the soft boot budget (default 10 s), logs a warning and attaches
 * runtime waitUntil if available as defense-in-depth, then KEEPS directly
 * awaiting the full work promise up to hardTimeoutMs (default 30 s, plus up to
 * reportGraceMs = 3 s when reportFailure is already in flight). Returning early
 * at 10 s allowed Vercel to suspend the instance before the DB request and
 * Sentry report finished. Boot still cannot hang forever if the DB never
 * answers: at hardTimeoutMs it logs and resolves 'budget_elapsed'.
 * Never throws or exits.
 */
export async function runServerlessAuditSelfTest(
  opts: ServerlessSelfTestOptions,
): Promise<ServerlessSelfTestOutcome> {
  const budgetMs = opts.budgetMs ?? SERVERLESS_SELF_TEST_BOOT_BUDGET_MS;
  const hardTimeoutMs = Math.max(
    budgetMs,
    opts.hardTimeoutMs ?? SERVERLESS_SELF_TEST_HARD_TIMEOUT_MS,
  );
  const reportGraceMs = Math.max(0, opts.reportGraceMs ?? SERVERLESS_SELF_TEST_REPORT_GRACE_MS);
  const write = opts.write ?? ((line: string) => void process.stderr.write(line));

  const state: SelfTestRunState = { reporting: false };
  const work: Promise<'passed' | 'failed'> = runWithOneRetry(opts, state)
    .catch((): 'failed' => 'failed')
    .finally(() => {
      if (bootGlobal[IN_FLIGHT_SELF_TEST_KEY] === work) {
        delete bootGlobal[IN_FLIGHT_SELF_TEST_KEY];
      }
    });
  bootGlobal[IN_FLIGHT_SELF_TEST_KEY] = work;

  const softDeadline = createDeadline(budgetMs);
  let raced: 'passed' | 'failed' | 'elapsed';
  try {
    raced = await Promise.race([work, softDeadline.promise]);
  } finally {
    softDeadline.clear();
  }
  if (raced !== 'elapsed') {
    return raced;
  }

  const attached = attachKeepAlive(work, opts.keepAlive);
  const keepAliveNote = attached ? 'keepAlive attached' : 'no runtime waitUntil available';
  try {
    write(
      `[GAP-338] admin audit self-test still running after ${budgetMs} ms boot budget; continuing bounded wait up to ${hardTimeoutMs} ms (${keepAliveNote}, non-fatal)\n`,
    );
  } catch {
    // Ignore logging failures.
  }

  const remainingMs = Math.max(0, hardTimeoutMs - budgetMs);
  if (remainingMs > 0) {
    const hardDeadline = createDeadline(remainingMs);
    try {
      raced = await Promise.race([work, hardDeadline.promise]);
    } finally {
      hardDeadline.clear();
    }
    if (raced !== 'elapsed') {
      return raced;
    }
  }

  if (state.reporting && reportGraceMs > 0) {
    const graceDeadline = createDeadline(reportGraceMs);
    try {
      raced = await Promise.race([work, graceDeadline.promise]);
    } finally {
      graceDeadline.clear();
    }
    if (raced !== 'elapsed') {
      return raced;
    }
  }

  try {
    write(
      `[GAP-338] admin audit self-test did not finish within ${hardTimeoutMs} ms hard ceiling; boot continues (${keepAliveNote}, non-fatal)\n`,
    );
  } catch {
    // Ignore logging failures.
  }
  return 'budget_elapsed';
}
