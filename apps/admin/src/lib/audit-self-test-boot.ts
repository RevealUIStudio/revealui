/**
 * GAP-338 follow-up: keep the serverless admin audit self-test alive until it
 * finishes, retry it once on a transient database connect error, and log only
 * a safe cause code when it still fails.
 *
 * Why: on Vercel the serverless self-test used to run fire-and-forget. When the
 * instance was suspended right after a fast response, the in-flight Neon HTTP
 * request was cut off, and the failure ("Error connecting to database:
 * TypeError: fetch failed") was only flushed on a later wake. Awaiting the
 * self-test inside register() keeps the instance busy until it settles, so the
 * round trip and the Sentry report finish before the response can end.
 *
 * - waitUntil from @vercel/functions is not a dependency of apps/admin, and it
 *   and next/server after() both need a request context, which instrumentation
 *   register() does not have (after() throws outside a request scope). So this
 *   module uses a bounded await instead: Promise.race against a timeout, so
 *   boot never hangs and the self-test stays non-fatal.
 * - One retry, only for transient connect errors. The classification mirrors
 *   isTransientDbConnectError in apps/server/src/jobs/audit-anchor-db-retry.ts,
 *   which apps/admin must not import (app boundary). It also follows the Neon
 *   driver's sourceError link, where the fetch TypeError hangs.
 * - The logged cause_code is a closed list of error codes. Messages, URLs,
 *   hosts and credentials are never copied into it.
 */

const MAX_CAUSE_DEPTH = 8;

/** Total time register() waits for the serverless self-test, retries included. */
export const SERVERLESS_SELF_TEST_BOOT_BUDGET_MS = 10_000;
/** Backoff before the single retry. */
export const SERVERLESS_SELF_TEST_RETRY_DELAY_MS = 400;

// Mirrors TRANSIENT_CODES in apps/server/src/jobs/audit-anchor-db-retry.ts.
const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ECONNABORTED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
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

// Mirrors TRANSIENT_MESSAGE_SNIPPETS in the same server module.
const TRANSIENT_MESSAGE_SNIPPETS = [
  'fetch failed',
  'Error connecting to database',
  'Connect Timeout Error',
  'socket hang up',
  'ECONNRESET',
  'ETIMEDOUT',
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

export function defaultSelfTestSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The error and everything reachable through .cause or .sourceError, breadth
 * first, bounded by depth and cycle-safe.
 */
function errorFrames(err: unknown): object[] {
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

function readMessage(frame: object): string {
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

function messageIsTransient(message: string): boolean {
  return TRANSIENT_MESSAGE_SNIPPETS.some((snippet) => message.includes(snippet));
}

/**
 * True only for connect or fetch failures. A statement error (SQLSTATE class
 * 22, 23, 42, 3D or 3F) anywhere on the chain returns false, even if a wrapper
 * mentions the network. Same rules as the server helper, plus sourceError.
 */
export function isTransientDbConnectError(err: unknown): boolean {
  const frames = errorFrames(err);
  for (const frame of frames) {
    const code = readStringField(frame, 'code');
    if (code && isNonRetryableSqlState(code)) return false;
  }
  for (const frame of frames) {
    const code = readStringField(frame, 'code');
    if (code && TRANSIENT_CODES.has(code)) return true;
    if (messageIsTransient(readMessage(frame))) return true;
  }
  return false;
}

/**
 * The first error code on the chain (cause and sourceError) that is on the
 * closed loggable list or is a SQLSTATE, else 'none'. Never returns message
 * text, so URLs, hosts and credentials cannot reach the log through it.
 */
export function extractSafeDbCauseCode(err: unknown): string {
  for (const frame of errorFrames(err)) {
    const code = readStringField(frame, 'code');
    if (!code) continue;
    if (LOGGABLE_CAUSE_CODES.has(code)) return code;
    if (isSqlState(code)) {
      return code;
    }
  }
  return 'none';
}

export interface ServerlessSelfTestOptions {
  /** Runs the self-test once. */
  selfTest: () => Promise<void>;
  /** Reports a final failure to Sentry. Must never throw. */
  reportFailure: (err: unknown) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
  budgetMs?: number;
  write?: (line: string) => void;
}

export type ServerlessSelfTestOutcome = 'passed' | 'failed' | 'budget_elapsed';

const FAILURE_PREFIX =
  '[GAP-338] ADMIN AUDIT SELF-TEST FAILED - admin audit emits may not be persisting: ';

async function runWithOneRetry(opts: ServerlessSelfTestOptions): Promise<'passed' | 'failed'> {
  const write = opts.write ?? ((line: string) => void process.stderr.write(line));
  const sleep = opts.sleep ?? defaultSelfTestSleep;
  const retryDelayMs = opts.retryDelayMs ?? SERVERLESS_SELF_TEST_RETRY_DELAY_MS;

  let attempts = 1;
  try {
    await opts.selfTest();
    return 'passed';
  } catch (first) {
    if (!isTransientDbConnectError(first)) {
      await reportFinalFailure(first, attempts, opts, write);
      return 'failed';
    }
  }

  await sleep(retryDelayMs);
  attempts = 2;
  try {
    await opts.selfTest();
    return 'passed';
  } catch (second) {
    await reportFinalFailure(second, attempts, opts, write);
    return 'failed';
  }
}

async function reportFinalFailure(
  err: unknown,
  attempts: number,
  opts: ServerlessSelfTestOptions,
  write: (line: string) => void,
): Promise<void> {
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

/**
 * Await the serverless self-test (with one transient retry and its failure
 * report) for at most budgetMs. Resolves 'budget_elapsed' if the budget runs
 * out first; the self-test then keeps running in the background as before.
 * Never throws and never exits.
 */
export async function runServerlessAuditSelfTest(
  opts: ServerlessSelfTestOptions,
): Promise<ServerlessSelfTestOutcome> {
  const budgetMs = opts.budgetMs ?? SERVERLESS_SELF_TEST_BOOT_BUDGET_MS;
  const write = opts.write ?? ((line: string) => void process.stderr.write(line));

  const work: Promise<'passed' | 'failed'> = runWithOneRetry(opts).catch((): 'failed' => 'failed');

  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<'budget_elapsed'>((resolve) => {
    timer = setTimeout(() => resolve('budget_elapsed'), budgetMs);
  });
  try {
    const raced = await Promise.race([work, budget]);
    if (raced === 'budget_elapsed') {
      try {
        write(
          `[GAP-338] admin audit self-test still running after ${budgetMs} ms boot budget; boot continues (non-fatal)\n`,
        );
      } catch {
        // Ignore logging failures.
      }
      return 'budget_elapsed';
    }
    return raced;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
