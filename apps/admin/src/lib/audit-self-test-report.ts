/**
 * GAP-338: report a failed admin audit self-test to Sentry.
 *
 * The self-test runs once per cold start. A failure used to reach stderr only,
 * so nothing alerted on it. This sends ONE fixed message with eight tags:
 *
 * - check: always `audit_self_test`
 * - stage: `write` or `readback`
 * - sqlstate: five characters of 0-9 and A-Z found on the cause/sourceError
 *   chain, else `none`
 * - reason: a value from a closed list (see `classifyAuditSelfTestFailure`)
 * - db_target: which database this process points at, as a fixed label from a
 *   closed list (see `classifyDbTarget`). Never the URL, host or endpoint id.
 * - region, vercel_env, boot_mode: where it ran, from closed lists (see
 *   `classifyRuntimeLocation`). No deployment id, URL or host.
 *
 * It never sends the error, its message or stack, the cause chain, SQL text,
 * bound parameters, event or actor ids, the original exception or any extra
 * data. The audit write error names the event id and the failed SQL, the SDK
 * follows `cause` on a captured exception, and an INSERT failure carries actor
 * ids, addresses and emails as parameters, so only a message is sent. The admin
 * beforeSend (src/lib/config/sentry.ts) also strips request, user and
 * breadcrumbs from events with this fingerprint. This module never throws.
 */

import { createHash } from 'node:crypto';
import {
  CONNECTION_ERROR_CODES,
  classifyTransientDbError,
  readErrorFrameMessage,
  TIMEOUT_ERROR_CODES,
  walkErrorFrames,
} from './audit-self-test-boot';
import { AUDIT_SELF_TEST_FINGERPRINT } from './config/audit-self-test-scrub';

export { AUDIT_SELF_TEST_FINGERPRINT };
export const AUDIT_SELF_TEST_MESSAGE = 'admin_audit_self_test_failed';

/**
 * Fixed labels for the database this process connects to. The allowlist holds
 * unsalted SHA-256 hashes of the Neon endpoint ids (the first host label
 * without a "-pooler" suffix), only so the source does not spell out an
 * endpoint id. Endpoint ids are host names, not credentials, so the hashes are
 * not a security control. When the Neon endpoint changes (for example after
 * the PG18 cutover), add its hash here.
 */
export type AuditSelfTestDbTarget =
  | 'prod_pg17'
  | 'prod_pg18'
  | 'staging'
  | 'local'
  | 'other'
  | 'unset';

/** SHA-256 hex of a Neon endpoint id to its fixed label. */
export type AuditSelfTestDbTargetMap = ReadonlyMap<string, AuditSelfTestDbTarget>;

export const DB_TARGET_BY_ENDPOINT_HASH: AuditSelfTestDbTargetMap = new Map<
  string,
  AuditSelfTestDbTarget
>([
  ['244f5c67c10581f25217648fc956d99ff994086f141a4ccba4961579d757fb6d', 'prod_pg17'],
  ['ef86e48d0107fde6da82d92e52674161f3f3316f164d5e533963752fc99b562a', 'prod_pg18'],
  ['32977a41432ad3c5e76740b6bf025434a43e374ec453513e6a3887e97b197df1', 'staging'],
]);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const POOLER_SUFFIX = '-pooler';

export type AuditSelfTestStage = 'write' | 'readback';

export type AuditSelfTestReason =
  | 'function_resolution'
  | 'permission'
  | 'constraint'
  | 'connection'
  | 'timeout'
  | 'seq_allocation'
  | 'readback_missing'
  | 'other';

export interface AuditSelfTestFailureTags {
  check: 'audit_self_test';
  stage: AuditSelfTestStage;
  sqlstate: string;
  reason: AuditSelfTestReason;
}

export type AuditSelfTestEnv = Record<string, string | undefined>;

export interface AuditSelfTestRuntimeLocation {
  region: string;
  vercel_env: string;
  boot_mode: 'forge' | 'serverless';
}

const VERCEL_REGIONS = new Set([
  'arn1',
  'bom1',
  'cdg1',
  'cle1',
  'cpt1',
  'dub1',
  'dxb1',
  'fra1',
  'gru1',
  'hkg1',
  'hnd1',
  'iad1',
  'icn1',
  'kix1',
  'lhr1',
  'pdx1',
  'sfo1',
  'sin1',
  'syd1',
]);
const VERCEL_ENVS = new Set(['production', 'preview', 'development']);

/** Minimal Sentry surface this reporter needs (the Next.js SDK satisfies it). */
export interface AuditSelfTestSentryLike {
  withScope(
    callback: (scope: {
      setTag(key: string, value: string): void;
      setLevel(level: 'error'): void;
      setFingerprint(fingerprint: string[]): void;
    }) => void,
  ): void;
  captureMessage(message: string): unknown;
  flush(timeoutMs?: number): Promise<boolean>;
}

const FLUSH_TIMEOUT_MS = 2000;
// Shares the retry helper's connection codes and keeps ENOTFOUND for reporting.
const REPORT_CONNECTION_CODES: ReadonlySet<string> = new Set([
  ...CONNECTION_ERROR_CODES,
  'ENOTFOUND',
]);

/**
 * Node and driver error codes. Some, like EPIPE, are five characters of 0-9
 * and A-Z, so they would pass the SQLSTATE shape check. They are error codes,
 * never a SQLSTATE, and are kept as the node code instead.
 */
function isNodeErrorCode(code: string): boolean {
  return REPORT_CONNECTION_CODES.has(code) || TIMEOUT_ERROR_CODES.has(code);
}

/** True for exactly five characters, each 0-9 or A-Z. No pattern matching. */
export function isSqlState(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 5) return false;
  for (const ch of value) {
    const isDigit = ch >= '0' && ch <= '9';
    const isUpper = ch >= 'A' && ch <= 'Z';
    if (!(isDigit || isUpper)) return false;
  }
  return true;
}

interface ChainFacts {
  sqlstate: string | undefined;
  nodeCode: string | undefined;
  seqAllocation: boolean;
}

function walkChain(error: unknown): ChainFacts {
  const facts: ChainFacts = { sqlstate: undefined, nodeCode: undefined, seqAllocation: false };
  for (const frame of walkErrorFrames(error)) {
    const code = (frame as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (isNodeErrorCode(code)) {
        if (facts.nodeCode === undefined) facts.nodeCode = code;
      } else {
        if (facts.sqlstate === undefined && isSqlState(code)) facts.sqlstate = code;
        if (facts.nodeCode === undefined && !isSqlState(code)) facts.nodeCode = code;
      }
    }
    // The message is read only to classify. It is never sent.
    if (readErrorFrameMessage(frame).includes('allocate audit_log seq')) {
      facts.seqAllocation = true;
    }
  }
  return facts;
}

/**
 * Where the self-test ran: the Vercel region and environment when they are on
 * a closed list (else `other`, or `none` when unset), and whether this is a
 * forge boot or a serverless cold start. Fixed labels only.
 */
export function classifyRuntimeLocation(env: AuditSelfTestEnv): AuditSelfTestRuntimeLocation {
  const pick = (value: string | undefined, allowed: ReadonlySet<string>): string => {
    if (!value) return 'none';
    return allowed.has(value) ? value : 'other';
  };
  return {
    region: pick(env.VERCEL_REGION, VERCEL_REGIONS),
    vercel_env: pick(env.VERCEL_ENV, VERCEL_ENVS),
    boot_mode: env.RUNTIME_INIT ? 'forge' : 'serverless',
  };
}

/**
 * Label the database target from the env fallback the db client uses
 * (POSTGRES_URL, then DATABASE_URL). Returns a fixed label only. A value that
 * does not parse is `other`. The URL, host and endpoint id are never returned.
 *
 * `endpointHashes` defaults to the real allowlist. Tests pass a map built from
 * fabricated endpoint ids, so no real endpoint id appears in the tests.
 */
export function classifyDbTarget(
  env: AuditSelfTestEnv,
  endpointHashes: AuditSelfTestDbTargetMap = DB_TARGET_BY_ENDPOINT_HASH,
): AuditSelfTestDbTarget {
  const connectionString = env.POSTGRES_URL || env.DATABASE_URL;
  if (!connectionString) return 'unset';
  let hostname: string;
  try {
    hostname = new URL(connectionString).hostname.toLowerCase();
  } catch {
    return 'other';
  }
  if (LOCAL_HOSTS.has(hostname)) return 'local';
  const firstLabel = hostname.split('.')[0] ?? '';
  const endpoint = firstLabel.endsWith(POOLER_SUFFIX)
    ? firstLabel.slice(0, firstLabel.length - POOLER_SUFFIX.length)
    : firstLabel;
  const hash = createHash('sha256').update(endpoint).digest('hex');
  return endpointHashes.get(hash) ?? 'other';
}

/**
 * Name the stage and classify the reason. Pure. Reads text only to classify.
 * Shares transient connection/timeout classification (including UND_ERR_SOCKET,
 * "fetch failed", and sourceError traversal) with audit-self-test-boot.ts so
 * real SQL/sequence errors remain separate from dropped connections.
 */
export function classifyAuditSelfTestFailure(error: unknown): AuditSelfTestFailureTags {
  const stage: AuditSelfTestStage =
    error instanceof Error && error.name === 'AuditWriteError' ? 'write' : 'readback';
  const facts = walkChain(error);
  const sqlstate = facts.sqlstate ?? 'none';
  const transientKind = classifyTransientDbError(error);

  let reason: AuditSelfTestReason = 'other';
  if (sqlstate === '42883' || sqlstate === '42P18') reason = 'function_resolution';
  else if (sqlstate === '42501') reason = 'permission';
  else if (sqlstate.startsWith('23')) reason = 'constraint';
  else if (sqlstate.startsWith('08')) reason = 'connection';
  else if (sqlstate === '57014') reason = 'timeout';
  else if (transientKind === 'timeout') reason = 'timeout';
  else if (
    transientKind === 'connection' ||
    (facts.nodeCode && REPORT_CONNECTION_CODES.has(facts.nodeCode))
  )
    reason = 'connection';
  else if (facts.seqAllocation) reason = 'seq_allocation';
  else if (stage === 'readback' && sqlstate === 'none') reason = 'readback_missing';

  return { check: 'audit_self_test', stage, sqlstate, reason };
}

async function loadSentry(): Promise<AuditSelfTestSentryLike> {
  const sentry = await import('@sentry/nextjs');
  return sentry as unknown as AuditSelfTestSentryLike;
}

/**
 * Report a failed audit self-test. Resolves once the message is queued and
 * flushed (bounded), so a serverless instance does not freeze with it unsent.
 * Never throws: reporting must not turn a failed self-test into a crash.
 */
export async function reportAuditSelfTestFailure(
  error: unknown,
  sentry?: AuditSelfTestSentryLike,
  env: AuditSelfTestEnv = process.env,
): Promise<void> {
  try {
    const client = sentry ?? (await loadSentry());
    const tags = classifyAuditSelfTestFailure(error);
    const dbTarget = classifyDbTarget(env);
    const where = classifyRuntimeLocation(env);
    client.withScope((scope) => {
      scope.setTag('check', tags.check);
      scope.setTag('stage', tags.stage);
      scope.setTag('sqlstate', tags.sqlstate);
      scope.setTag('reason', tags.reason);
      scope.setTag('db_target', dbTarget);
      scope.setTag('region', where.region);
      scope.setTag('vercel_env', where.vercel_env);
      scope.setTag('boot_mode', where.boot_mode);
      scope.setLevel('error');
      scope.setFingerprint([AUDIT_SELF_TEST_FINGERPRINT]);
      client.captureMessage(AUDIT_SELF_TEST_MESSAGE);
    });
    await client.flush(FLUSH_TIMEOUT_MS);
  } catch {
    // Reporting is best effort. The failure is already on stderr.
  }
}
