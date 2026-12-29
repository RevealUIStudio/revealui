/**
 * Forge entitlement sync.
 *
 * A self-hosted (Forge) install is licensed by one signed license key, which the
 * process verifies offline at boot. Pro and Max routes, however, read the
 * request entitlement context (`account_entitlements`, resolved through an
 * account membership), and a Forge sign-up never creates an account. Without a
 * bridge, a valid Max key leaves every signed-in user on the Free entitlement
 * for those routes.
 *
 * This module is that bridge. At boot, and on a slow interval, it projects the
 * already-verified process license onto the database:
 *
 *   account  -> licenses row -> account_entitlements row -> memberships
 *
 * Guards (each has a test):
 * - Runs only when `REVEALUI_DEPLOYMENT_MODE` is explicitly `forge`. Hosted and
 *   unset postures are a no-op and never read or write anything.
 * - Reads the license only from the verified process state
 *   (`getLicensePayload`), and requires the configured key to carry the same
 *   `jti` as that verified payload. An unverified or foreign key writes nothing.
 * - The entitlement row is always source `grant`. A row written by any other
 *   source (checkout, reconciler, sign-up) is never overwritten.
 * - Super-admin users receive an `admin` membership, never `owner`, so the
 *   platform-operator Enterprise grant cannot lift the install above the tier
 *   the key carries.
 * - Idempotent: a second run against unchanged state writes nothing.
 * - Runs are serialized (one at a time). Overlapping runs cannot create
 *   duplicate licenses rows, and a slow run is never stacked by the interval.
 * - Logs never carry the license key or the customer id. A failed run logs a
 *   fixed message plus the error class name and the database error code only,
 *   because the database driver puts the query parameters (the key, the
 *   customer id) into its error message.
 *
 * Lapse, renewal and swap (what the sync does and does not touch):
 * - Key gone, expired, or replaced by one for a different customer: the
 *   previously synced entitlement is set to `expired`, so every user falls to
 *   Free on entitlement routes. That alone is the lapse; memberships are not
 *   touched, so a renewal for the same customer only has to reactivate the
 *   entitlement and everyone is back, with the same roles.
 * - Key for a different customer (A to B): the old account's ACTIVE
 *   memberships are deleted so the new account is the one users resolve to
 *   (resolution picks the oldest active membership). On swap back (B to A)
 *   the memberships are recreated with the right roles (`admin` for a
 *   super-admin, `member` for everyone else).
 * - A manual revoke (an account membership whose status is `revoked`, or any
 *   status other than `active`) is respected: the sync never reactivates it,
 *   never rewrites its role, and never deletes it. A user whose membership was
 *   revoked by hand stays revoked through lapse, renewal and swap. To give
 *   such a user access again, set the membership back to `active` by hand.
 *
 * Domain limits come from the verified key's plan. Legacy `maxSites` and
 * `maxUsers` claims do not reduce the current entitlements.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rolesFromUserJson } from '@revealui/auth/platform-operator';
import { getConfiguredStripeMode } from '@revealui/config/stripe-mode';
import { getPlanLimitsForLicense } from '@revealui/contracts/pricing';
import { getExplicitDeploymentMode } from '@revealui/core/deployment-mode';
import { getLicensePayload, type LicensePayload, readLicenseJti } from '@revealui/core/license';
import { decryptLicenseKey } from '@revealui/core/license-encryption';
import { logger } from '@revealui/core/observability/logger';
import { getClient } from '@revealui/db';
import type { Database } from '@revealui/db/client';
import {
  accountEntitlements,
  accountMemberships,
  accounts,
  licenses,
  users,
} from '@revealui/db/schema';
import { and, desc, eq, isNull, like, ne } from 'drizzle-orm';
import { buildHostedEntitlementValues } from './hosted-entitlement.js';
import { getHostedLimitsForTier, toHostedDomainLimits } from './tier-limits.js';

/** Every account this module creates carries this slug prefix (and the same id). */
export const FORGE_ACCOUNT_PREFIX = 'forge-';

/** Re-sync cadence in the long-running worker; picks up users created after boot. */
export const FORGE_SYNC_INTERVAL_MS = 60_000;

/** The boot chain waits at most this long for the first sync. */
export const FORGE_BOOT_SYNC_TIMEOUT_MS = 15_000;

/** A run holds the serialization lock for at most this long, so a hung query cannot block every later run. */
const RUN_GUARD_MS = 120_000;

let chain: Promise<void> = Promise.resolve();
let activeRuns = 0;

/**
 * Serialize runs. Concurrent callers queue and run one after another, so a
 * second run sees the first run's rows (the licenses table has no unique index
 * that stops two concurrent inserts for a null subscription id).
 */
function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  activeRuns += 1;
  let finished = false;
  const finish = () => {
    if (!finished) {
      finished = true;
      activeRuns -= 1;
    }
  };
  const previous = chain;
  let release: () => void = () => undefined;
  chain = new Promise<void>((resolve) => {
    release = resolve;
  });
  return previous.then(async () => {
    const guard = setTimeout(() => {
      finish();
      release();
    }, RUN_GUARD_MS);
    guard.unref?.();
    try {
      return await fn();
    } finally {
      clearTimeout(guard);
      finish();
      release();
    }
  });
}

/** Upper bound on users projected per run (Forge caps users far below this). */
const MAX_USERS_PER_RUN = 1000;

export type ForgeSyncSkipReason =
  | 'not_forge_mode'
  | 'key_not_configured'
  | 'key_mismatch'
  | 'foreign_entitlement';

export type ForgeSyncResult =
  | { status: 'skipped'; reason: ForgeSyncSkipReason }
  | { status: 'retired'; accounts: number }
  | {
      status: 'synced';
      accountId: string;
      tier: LicensePayload['tier'];
      entitlementStatus: 'active' | 'expired';
      wrote: boolean;
      membershipsAdded: number;
    };

export interface ForgeSyncOptions {
  db?: Database;
  env?: Record<string, string | undefined>;
  /** Verified payload. Defaults to the process license state. */
  payload?: LicensePayload | null;
  /** Raw license JWT. Defaults to the decrypted `REVEALUI_LICENSE_KEY`. */
  licenseKey?: string | null;
  now?: Date;
}

/** Deterministic, collision-resistant account id for one license customer. */
export function forgeAccountIdForCustomer(customerId: string): string {
  const digest = createHash('sha256').update(customerId).digest('hex').slice(0, 20);
  return `${FORGE_ACCOUNT_PREFIX}${digest}`;
}

async function readConfiguredLicenseKey(
  env: Record<string, string | undefined>,
): Promise<string | null> {
  const raw = env.REVEALUI_LICENSE_KEY;
  if (!raw?.trim()) return null;
  try {
    return await decryptLicenseKey(raw);
  } catch {
    return null;
  }
}

/**
 * Expire the entitlement of every synced account except `keepAccountId`.
 * When `dropActiveMemberships` is set (a swap to a different customer), also
 * delete that account's ACTIVE memberships so users resolve to the new account.
 * Memberships in any other status (a manual revoke) are never touched.
 *
 * The entitlement lookup is by account id alone: `account_entitlements` is keyed
 * by account, so a row in the other billing mode is the same row.
 */
async function retireForgeAccounts(
  db: Database,
  now: Date,
  keepAccountId: string | null,
  dropActiveMemberships: boolean,
): Promise<number> {
  const forgeAccounts = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      keepAccountId
        ? and(like(accounts.id, `${FORGE_ACCOUNT_PREFIX}%`), ne(accounts.id, keepAccountId))
        : like(accounts.id, `${FORGE_ACCOUNT_PREFIX}%`),
    );

  let retired = 0;
  for (const { id } of forgeAccounts) {
    const [entitlement] = await db
      .select({ status: accountEntitlements.status, source: accountEntitlements.source })
      .from(accountEntitlements)
      .where(eq(accountEntitlements.accountId, id))
      .limit(1);
    if (entitlement?.source === 'grant' && entitlement.status !== 'expired') {
      await db
        .update(accountEntitlements)
        .set({ status: 'expired', meteringStatus: 'paused', graceUntil: null, updatedAt: now })
        .where(eq(accountEntitlements.accountId, id));
      retired += 1;
    }
    if (dropActiveMemberships) {
      await db
        .delete(accountMemberships)
        .where(and(eq(accountMemberships.accountId, id), eq(accountMemberships.status, 'active')));
    }
  }
  return retired;
}

async function upsertLicenseRow(
  db: Database,
  params: {
    payload: LicensePayload;
    licenseKey: string;
    status: 'active' | 'expired';
    mode: 'live' | 'test';
    now: Date;
  },
): Promise<void> {
  const { payload, licenseKey, status, mode, now } = params;
  const expiresAt = payload.exp ? new Date(payload.exp * 1000) : null;
  const perpetual = payload.perpetual === true;

  const rows = await db
    .select({
      id: licenses.id,
      licenseKey: licenses.licenseKey,
      tier: licenses.tier,
      status: licenses.status,
      perpetual: licenses.perpetual,
      expiresAt: licenses.expiresAt,
    })
    .from(licenses)
    .where(
      and(
        eq(licenses.customerId, payload.customerId),
        eq(licenses.mode, mode),
        isNull(licenses.subscriptionId),
        isNull(licenses.deletedAt),
      ),
    )
    .orderBy(desc(licenses.createdAt));

  const values = {
    licenseKey,
    tier: payload.tier,
    status,
    perpetual,
    expiresAt,
  };

  const [current, ...older] = rows;
  if (!current) {
    await db.insert(licenses).values({
      id: randomUUID(),
      userId: null,
      customerId: payload.customerId,
      mode,
      subscriptionId: null,
      ...values,
    });
    return;
  }

  const unchanged =
    current.licenseKey === values.licenseKey &&
    current.tier === values.tier &&
    current.status === values.status &&
    current.perpetual === values.perpetual &&
    (current.expiresAt?.getTime() ?? null) === (values.expiresAt?.getTime() ?? null);
  if (!unchanged) {
    await db
      .update(licenses)
      .set({ ...values, updatedAt: now })
      .where(eq(licenses.id, current.id));
  }

  // Older rows for the same customer (a previous key) must not stay active.
  for (const row of older) {
    if (row.status === 'active') {
      await db
        .update(licenses)
        .set({ status: 'expired', updatedAt: now })
        .where(eq(licenses.id, row.id));
    }
  }
}

/**
 * Project the verified process license onto account, licenses row, entitlement
 * row and memberships. Safe to call repeatedly. Never throws for an expected
 * skip; database errors propagate so the caller can log them.
 */
export function syncForgeEntitlement(options: ForgeSyncOptions = {}): Promise<ForgeSyncResult> {
  // Not in forge mode: answer without queueing behind a running sync.
  if (getExplicitDeploymentMode(options.env ?? process.env) !== 'forge') {
    return Promise.resolve({ status: 'skipped', reason: 'not_forge_mode' });
  }
  return runExclusive(() => runSync(options));
}

async function runSync(options: ForgeSyncOptions): Promise<ForgeSyncResult> {
  const env = options.env ?? process.env;
  if (getExplicitDeploymentMode(env) !== 'forge') {
    return { status: 'skipped', reason: 'not_forge_mode' };
  }

  const db = options.db ?? getClient();
  const now = options.now ?? new Date();
  const mode = getConfiguredStripeMode();
  const payload = options.payload === undefined ? getLicensePayload() : options.payload;

  // No verified license: nothing may stay active on the strength of an old key.
  if (!payload) {
    const retired = await retireForgeAccounts(db, now, null, false);
    return { status: 'retired', accounts: retired };
  }

  const licenseKey =
    options.licenseKey === undefined ? await readConfiguredLicenseKey(env) : options.licenseKey;
  if (!licenseKey) {
    return { status: 'skipped', reason: 'key_not_configured' };
  }

  // The stored key must be the one the process verified.
  if (!payload.jti || (await readLicenseJti(licenseKey)) !== payload.jti) {
    logger.warn('[forge-entitlement-sync] configured key does not match verified license; skip');
    return { status: 'skipped', reason: 'key_mismatch' };
  }

  const accountId = forgeAccountIdForCustomer(payload.customerId);
  const expired = payload.exp !== undefined && payload.exp * 1000 <= now.getTime();
  const entitlementStatus = expired ? 'expired' : 'active';

  // Never overwrite an entitlement some other writer owns. The row is keyed by
  // account id alone, so the check is not narrowed by billing mode.
  const [existing] = await db
    .select({
      tier: accountEntitlements.tier,
      status: accountEntitlements.status,
      source: accountEntitlements.source,
      limits: accountEntitlements.limits,
      features: accountEntitlements.features,
      mode: accountEntitlements.mode,
      lastEventAt: accountEntitlements.lastEventAt,
    })
    .from(accountEntitlements)
    .where(eq(accountEntitlements.accountId, accountId))
    .limit(1);
  if (existing && existing.source !== 'grant') {
    logger.warn('[forge-entitlement-sync] entitlement owned by another source; skip', {
      accountId,
      source: existing.source,
    });
    return { status: 'skipped', reason: 'foreign_entitlement' };
  }

  // A key for a different customer supersedes the previously synced account.
  await retireForgeAccounts(db, now, accountId, true);

  await db
    .insert(accounts)
    .values({
      id: accountId,
      name: `Forge install (${payload.customerId})`,
      slug: accountId,
      status: 'active',
    })
    .onConflictDoNothing();

  await upsertLicenseRow(db, { payload, licenseKey, status: entitlementStatus, mode, now });

  const baseLimits = getHostedLimitsForTier(payload.tier);
  const { maxSites: _legacyMaxSites, ...currentLimits } = baseLimits;
  const limits = {
    ...currentLimits,
    ...toHostedDomainLimits(getPlanLimitsForLicense(payload)),
    maxAgentTasks: Number.MAX_SAFE_INTEGER,
  };
  const next = buildHostedEntitlementValues({
    tier: payload.tier,
    status: entitlementStatus,
    mode,
    lastEventAt: existing?.lastEventAt ?? null,
    now,
    source: 'grant',
    limits,
  });

  const entitlementUnchanged =
    existing !== undefined &&
    existing.tier === next.tier &&
    existing.status === next.status &&
    existing.mode === next.mode &&
    isDeepStrictEqual(existing.limits, next.limits) &&
    isDeepStrictEqual(existing.features, next.features);

  if (!entitlementUnchanged) {
    await db
      .insert(accountEntitlements)
      .values({ accountId, ...next, cogsBreakerTrippedAt: null, cogsBreakerReason: null })
      .onConflictDoUpdate({
        target: accountEntitlements.accountId,
        set: { ...next, cogsBreakerTrippedAt: null, cogsBreakerReason: null },
      });
  }

  const membershipsAdded = await ensureMemberships(db, accountId);

  if (!entitlementUnchanged || membershipsAdded > 0) {
    logger.info('[forge-entitlement-sync] synced', {
      accountId,
      tier: payload.tier,
      status: entitlementStatus,
      membershipsAdded,
    });
  }

  return {
    status: 'synced',
    accountId,
    tier: payload.tier,
    entitlementStatus,
    wrote: !entitlementUnchanged,
    membershipsAdded,
  };
}

/**
 * Add a membership for every active user that lacks one on the account.
 * Existing rows (including revoked ones) are left exactly as they are.
 */
async function ensureMemberships(db: Database, accountId: string): Promise<number> {
  const [activeUsers, existing] = await Promise.all([
    db
      .select({ id: users.id, json: users._json })
      .from(users)
      .where(eq(users.status, 'active'))
      .limit(MAX_USERS_PER_RUN),
    db
      .select({ userId: accountMemberships.userId })
      .from(accountMemberships)
      .where(eq(accountMemberships.accountId, accountId)),
  ]);

  const have = new Set(existing.map((row) => row.userId));
  const missing = activeUsers.filter((user) => !have.has(user.id));
  if (missing.length === 0) return 0;

  await db
    .insert(accountMemberships)
    .values(
      missing.map((user) => ({
        id: randomUUID(),
        accountId,
        userId: user.id,
        // Never `owner`: the platform-operator grant keys off an owner membership.
        role: rolesFromUserJson(user.json).includes('super-admin') ? 'admin' : 'member',
        status: 'active',
      })),
    )
    .onConflictDoNothing();

  return missing.length;
}

/**
 * Error fields that are safe to log. Never the message and never the error
 * object: the database driver puts the query parameters (license key, customer
 * id) into the message of a failed query. The code is the 5 character database
 * error code when there is one.
 */
function safeErrorFields(err: unknown): { errorName: string; errorCode?: string } {
  const errorName = err instanceof Error && err.name ? err.name : 'UnknownError';
  const candidates = [
    (err as { code?: unknown } | null)?.code,
    (err as { cause?: { code?: unknown } } | null)?.cause?.code,
  ];
  for (const candidate of candidates) {
    if (
      typeof candidate === 'string' &&
      candidate.length === 5 &&
      [...candidate].every((ch) => (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z'))
    ) {
      return { errorName, errorCode: candidate };
    }
  }
  return { errorName };
}

/**
 * Run the sync and log (never throw) on failure. For boot chains where a sync
 * problem must not stop the process: the license gate has already passed.
 * The failure log carries a fixed message, the error class name and the
 * database error code only (see safeErrorFields).
 */
export async function syncForgeEntitlementSafe(options: ForgeSyncOptions = {}): Promise<void> {
  try {
    await syncForgeEntitlement(options);
  } catch (err) {
    logger.error('[forge-entitlement-sync] failed (non-fatal)', undefined, safeErrorFields(err));
  }
}

/**
 * Boot call: like syncForgeEntitlementSafe, but the boot chain waits at most
 * `timeoutMs`. A hung database cannot stall the rest of boot; the run keeps
 * going in the background and the interval retries.
 */
export async function syncForgeEntitlementAtBoot(
  options: ForgeSyncOptions = {},
  timeoutMs: number = FORGE_BOOT_SYNC_TIMEOUT_MS,
): Promise<void> {
  if (getExplicitDeploymentMode(options.env ?? process.env) !== 'forge') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const outcome = await Promise.race([
    syncForgeEntitlementSafe(options).then(() => 'done' as const),
    timedOut,
  ]);
  if (timer) clearTimeout(timer);
  if (outcome === 'timeout') {
    logger.warn('[forge-entitlement-sync] boot sync still running; continuing boot', {
      timeoutMs,
    });
  }
}

/** True while a run is executing or queued. The interval skips a tick while this is true. */
export function isForgeSyncActive(): boolean {
  return activeRuns > 0;
}

/** Start the re-sync interval. No-op outside explicit forge mode. Returns a stop function. */
export function startForgeEntitlementSync(
  env: Record<string, string | undefined> = process.env,
): () => void {
  if (getExplicitDeploymentMode(env) !== 'forge') return () => undefined;
  const timer = setInterval(() => {
    // A slow run is never stacked: skip this tick while one is pending.
    if (isForgeSyncActive()) return;
    void syncForgeEntitlementSafe({ env });
  }, FORGE_SYNC_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
