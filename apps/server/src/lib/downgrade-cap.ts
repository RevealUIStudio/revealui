/**
 * Proactive Resource Capping on Tier Downgrade (GAP-105 M-03)
 *
 * When a user downgrades (e.g., Pro → Free), this module detects resources
 * that exceed the new tier's limits and soft-disables the excess:
 *
 *   - Sites over root domain or subdomain limit → archived (data preserved, read-only)
 *   - Team seats → unchanged (unlimited on every plan)
 *
 * Agent task metering is handled separately via meteringStatus in entitlements.
 * Capping is non-destructive: archived sites can be restored on upgrade.
 */

import {
  checkPlanSites,
  type LicenseTierId,
  TIER_LIMITS,
  type TierLimits,
} from '@revealui/contracts/pricing';
import { logger } from '@revealui/core/observability/logger';
import type { Database } from '@revealui/db/client';
import { accountMemberships, sites } from '@revealui/db/schema';
import { and, desc, eq, inArray, isNull, ne } from 'drizzle-orm';

// =============================================================================
// Tier Comparison
// =============================================================================

const TIER_RANK: Record<LicenseTierId, number> = {
  free: 0,
  pro: 1,
  max: 2,
  enterprise: 3,
};

/** Returns true if newTier has strictly lower rank than oldTier. */
export function isDowngrade(oldTier: LicenseTierId, newTier: LicenseTierId): boolean {
  return TIER_RANK[newTier] < TIER_RANK[oldTier];
}

/**
 * Returns true if newTier has strictly higher rank than oldTier. Equal tiers are
 * NOT an upgrade.
 *
 * The entitlement reconciler's monotonic-upward heal guard uses this. It lives
 * here, beside `isDowngrade` and sharing the one `TIER_RANK`, rather than in a
 * second copy of the map — a duplicated tier ordering is exactly the drift class
 * GAP-356 already is.
 */
export function isUpgrade(oldTier: LicenseTierId, newTier: LicenseTierId): boolean {
  return TIER_RANK[newTier] > TIER_RANK[oldTier];
}

// =============================================================================
// Capping Result
// =============================================================================

export interface CapResult {
  /** Whether any resources were capped. */
  capped: boolean;
  /** Number of sites archived due to exceeding new tier limit. */
  sitesArchived: number;
  /** Number of memberships revoked due to exceeding new tier limit. */
  membershipsRevoked: number;
  /** IDs of archived sites (for audit trail). */
  archivedSiteIds: string[];
  /** IDs of revoked memberships (for audit trail). */
  revokedMembershipIds: string[];
}

// =============================================================================
// Core Capping Logic
// =============================================================================

/**
 * Cap resources for an account after a tier downgrade.
 *
 * Idempotent: safe to call multiple times (already-archived sites won't be
 * re-archived, already-revoked memberships won't be touched).
 *
 * @param db - Database client (transactional or not)
 * @param accountId - The account being downgraded
 * @param oldTier - Previous tier
 * @param newTier - New (lower) tier
 * @returns Summary of what was capped
 */
export async function capResourcesOnDowngrade(
  db: Pick<Database, 'select' | 'update'>,
  accountId: string,
  oldTier: LicenseTierId,
  newTier: LicenseTierId,
): Promise<CapResult> {
  const result: CapResult = {
    capped: false,
    sitesArchived: 0,
    membershipsRevoked: 0,
    archivedSiteIds: [],
    revokedMembershipIds: [],
  };

  if (!isDowngrade(oldTier, newTier)) {
    return result;
  }

  const newLimits = TIER_LIMITS[newTier];

  // Get all member IDs for this account
  const members = await db
    .select({ userId: accountMemberships.userId })
    .from(accountMemberships)
    .where(
      and(eq(accountMemberships.accountId, accountId), eq(accountMemberships.status, 'active')),
    );

  const memberIds = members.map((m) => m.userId);
  if (memberIds.length === 0) return result;

  // Team seats are unlimited on every plan, including after a downgrade.
  // --- Cap root domains and subdomains ---
  if (newLimits.rootDomains !== null || newLimits.subdomains !== null) {
    await capDomains(db, memberIds, newLimits, result);
  }

  result.capped = result.sitesArchived > 0 || result.membershipsRevoked > 0;

  if (result.capped) {
    logger.info('Resources capped after tier downgrade', {
      accountId,
      oldTier,
      newTier,
      sitesArchived: result.sitesArchived,
      membershipsRevoked: result.membershipsRevoked,
    });
  }

  return result;
}

// =============================================================================
// Domain Capping
// =============================================================================

/**
 * Archive sites that exceed the new tier's root domain and subdomain limits.
 * Keeps the newest site that fits first, matching the previous newest-first
 * preference, and preserves every archived site's data.
 */
async function capDomains(
  db: Pick<Database, 'select' | 'update'>,
  memberIds: string[],
  limits: TierLimits,
  result: CapResult,
): Promise<void> {
  const rows = await db
    .select({ id: sites.id, settings: sites.settings })
    .from(sites)
    .where(
      and(inArray(sites.ownerId, memberIds), ne(sites.status, 'archived'), isNull(sites.deletedAt)),
    )
    .orderBy(desc(sites.createdAt), desc(sites.id));

  const kept: typeof rows = [];
  const idsToArchive: string[] = [];
  for (const row of rows) {
    // Studio consultation deliveries are governed by their own fulfillment.
    if (row.settings && typeof row.settings === 'object' && 'consultation' in row.settings) {
      continue;
    }
    const violation = checkPlanSites(limits, [...kept, row], kept);
    if (violation) idsToArchive.push(row.id);
    else kept.push(row);
  }

  if (idsToArchive.length === 0) return;

  await db
    .update(sites)
    .set({ status: 'archived', updatedAt: new Date() })
    .where(inArray(sites.id, idsToArchive));

  result.sitesArchived = idsToArchive.length;
  result.archivedSiteIds = idsToArchive;
}
