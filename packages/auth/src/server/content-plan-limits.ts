/**
 * Enforce root domain, subdomain and published page limits on content writes.
 * Uses existing sites, pages, license and entitlement storage; no new columns.
 */

import { getConfiguredStripeMode } from '@revealui/config/stripe-mode';
import {
  checkPlanSites,
  getPlanLimitsForLicense,
  type PlanLimits,
  type PlanSite,
} from '@revealui/contracts/pricing';
import { detectDeploymentMode } from '@revealui/core/deployment-mode';
import { getCurrentPlanLimits, getPublicKeys, validateLicenseKey } from '@revealui/core/license';
import { decryptLicenseKey } from '@revealui/core/license-encryption';
import type { Database } from '@revealui/db/client';
import {
  accountEntitlements,
  accountMemberships,
  licenses,
  pages,
  sites,
} from '@revealui/db/schema';
import { and, asc, count, eq, inArray, isNull, ne, or } from 'drizzle-orm';

export class PlanLimitError extends Error {
  readonly code = 'PLAN_LIMIT_REACHED';
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'PlanLimitError';
  }
}

/** Shared read policy for account entitlements. */
import { isHostedEntitlementUsable } from '@revealui/contracts/pricing';

export interface ContentPlanScope {
  limits: PlanLimits;
  /** null = the whole self-hosted deployment. */
  memberIds: string[] | null;
}

function limitsRank(limits: PlanLimits): number {
  const n = (v: number | null) => (v === null ? Number.MAX_SAFE_INTEGER : v);
  // Enterprise first, then paid plans by number of root domains, then Free.
  if (limits.rootDomains === null) return Number.MAX_SAFE_INTEGER;
  if (limits.pages !== null) return 0;
  return n(limits.rootDomains);
}

function isConsultation(settings: unknown): boolean {
  return Boolean(settings && typeof settings === 'object' && 'consultation' in settings);
}

/** Resolve the plan that governs content owned by `ownerId`. */
export async function resolveContentPlan(db: Database, ownerId: string): Promise<ContentPlanScope> {
  if (detectDeploymentMode(process.env as Record<string, string | undefined>) !== 'hosted') {
    return { limits: getCurrentPlanLimits(), memberIds: null };
  }
  return resolveHostedContentPlan(db, ownerId);
}

async function resolveHostedContentPlan(db: Database, ownerId: string): Promise<ContentPlanScope> {
  const [membership] = await db
    .select({ accountId: accountMemberships.accountId })
    .from(accountMemberships)
    .where(and(eq(accountMemberships.userId, ownerId), eq(accountMemberships.status, 'active')))
    .orderBy(asc(accountMemberships.createdAt))
    .limit(1);

  let memberIds = [ownerId];
  let licenseHolders = [ownerId];
  let limits = getPlanLimitsForLicense(null);
  const mode = getConfiguredStripeMode();

  if (membership) {
    const members = await db
      .select({ userId: accountMemberships.userId, role: accountMemberships.role })
      .from(accountMemberships)
      .where(
        and(
          eq(accountMemberships.accountId, membership.accountId),
          eq(accountMemberships.status, 'active'),
        ),
      );
    memberIds = [...new Set([ownerId, ...members.map((m) => m.userId)])];
    licenseHolders = [
      ...new Set([ownerId, ...members.filter((m) => m.role === 'owner').map((m) => m.userId)]),
    ];

    const [entitlement] = await db
      .select({
        tier: accountEntitlements.tier,
        status: accountEntitlements.status,
        graceUntil: accountEntitlements.graceUntil,
        limits: accountEntitlements.limits,
      })
      .from(accountEntitlements)
      .where(
        and(
          eq(accountEntitlements.accountId, membership.accountId),
          eq(accountEntitlements.mode, mode),
        ),
      )
      .limit(1);

    if (entitlement && isHostedEntitlementUsable(entitlement.status, entitlement.graceUntil)) {
      limits = getPlanLimitsForLicense({ tier: entitlement.tier });
    }
  }

  const rows = await db
    .select()
    .from(licenses)
    .where(
      and(
        inArray(licenses.userId, licenseHolders),
        inArray(licenses.status, ['active', 'support_expired']),
        isNull(licenses.deletedAt),
        eq(licenses.mode, mode),
      ),
    );

  const now = Date.now();
  for (const row of rows) {
    if (!row.perpetual && row.expiresAt && row.expiresAt.getTime() + 3 * 86_400_000 <= now) {
      continue;
    }
    let candidate = getPlanLimitsForLicense({ tier: row.tier, perpetual: row.perpetual });
    const publicKeys = getPublicKeys();
    if (publicKeys.length > 0) {
      let payload = null;
      try {
        payload = await validateLicenseKey(await decryptLicenseKey(row.licenseKey), publicKeys);
      } catch {
        payload = null;
      }
      if (payload && payload.tier === row.tier) {
        const { isJtiRevoked } = await import('@revealui/db');
        if (await isJtiRevoked(db, payload.jti)) continue;
        candidate = getPlanLimitsForLicense(payload);
      } else {
        continue;
      }
    }
    if (limitsRank(candidate) > limitsRank(limits)) limits = candidate;
  }

  return { limits, memberIds };
}

async function loadScopeSites(db: Database, scope: ContentPlanScope) {
  const live = and(isNull(sites.deletedAt), ne(sites.status, 'archived'));
  const rows = await db
    .select({ id: sites.id, settings: sites.settings, status: sites.status })
    .from(sites)
    .where(scope.memberIds === null ? live : and(live, inArray(sites.ownerId, scope.memberIds)))
    .orderBy(asc(sites.createdAt), asc(sites.id));
  // Studio consultation deliveries belong to separate buyers.
  return rows.filter((row) => !isConsultation(row.settings));
}

/** Check creating or changing one site. */
export async function assertSiteWithinPlan(
  db: Database,
  ownerId: string,
  next: PlanSite & { id?: string },
): Promise<void> {
  if (isConsultation(next.settings)) return;
  const scope = await resolveContentPlan(db, ownerId);
  if (scope.limits.rootDomains === null && scope.limits.subdomains === null) return;

  const current = await loadScopeSites(db, scope);
  const remaining = current.filter((site) => site.id !== next.id);
  const proposed: PlanSite[] = next.status === 'archived' ? remaining : [...remaining, next];

  // Keep the original position of an existing site so sites without domains
  // are classified the same way before and after an edit.
  if (next.id && next.status !== 'archived') {
    const index = current.findIndex((site) => site.id === next.id);
    if (index >= 0) {
      proposed.splice(proposed.length - 1, 1);
      proposed.splice(index, 0, next);
    }
  }

  const violation = checkPlanSites(scope.limits, proposed, current);
  if (violation) throw new PlanLimitError(violation.message);
}

/** Scheduled pages reserve a published page slot until published or cancelled. */
export function countsTowardPageLimit(status: string | null | undefined): boolean {
  return status === 'published' || status === 'scheduled';
}

/**
 * Check publishing a page. Drafts do not count.
 * Throws PlanLimitError when the plan has no page slot left.
 */
export async function assertPageWithinPlan(
  db: Database,
  siteId: string,
  pageId: string | null,
  nextStatus: string | null | undefined,
  currentStatus?: string | null,
): Promise<void> {
  if (!countsTowardPageLimit(nextStatus)) return;
  if (pageId && countsTowardPageLimit(currentStatus)) return;

  const [site] = await db
    .select({ id: sites.id, ownerId: sites.ownerId, settings: sites.settings })
    .from(sites)
    .where(and(eq(sites.id, siteId), isNull(sites.deletedAt)))
    .limit(1);
  if (!site || isConsultation(site.settings)) return;

  const scope = await resolveContentPlan(db, site.ownerId);
  if (scope.limits.pages === null) return;

  const siteRows = await db
    .select({ id: sites.id, settings: sites.settings })
    .from(sites)
    .where(
      and(
        isNull(sites.deletedAt),
        ne(sites.status, 'archived'),
        scope.memberIds === null ? undefined : inArray(sites.ownerId, scope.memberIds),
      ),
    );
  const ids = siteRows.filter((row) => !isConsultation(row.settings)).map((row) => row.id);
  if (ids.length === 0) return;

  const [result] = await db
    .select({ value: count() })
    .from(pages)
    .where(
      and(
        inArray(pages.siteId, ids),
        isNull(pages.deletedAt),
        or(eq(pages.status, 'published'), eq(pages.status, 'scheduled')),
        pageId ? ne(pages.id, pageId) : undefined,
      ),
    );
  const used = Number(result?.value ?? 0);
  if (used >= scope.limits.pages) {
    throw new PlanLimitError(
      `Published page limit reached (${used}/${scope.limits.pages}). Unpublish a page, save this one as a draft, or upgrade your plan.`,
    );
  }
}

/** Restoring an archived site republishes its published pages. */
export async function assertRestoredSitePagesWithinPlan(
  db: Database,
  siteId: string,
  ownerId: string,
): Promise<void> {
  const scope = await resolveContentPlan(db, ownerId);
  if (scope.limits.pages === null) return;

  const siteRows = await db
    .select({ id: sites.id, settings: sites.settings, status: sites.status })
    .from(sites)
    .where(
      and(
        isNull(sites.deletedAt),
        scope.memberIds === null ? undefined : inArray(sites.ownerId, scope.memberIds),
      ),
    );
  const target = siteRows.find((row) => row.id === siteId);
  if (!target || isConsultation(target.settings)) return;
  const ids = siteRows
    .filter((row) => !isConsultation(row.settings))
    .filter((row) => row.status !== 'archived' || row.id === siteId)
    .map((row) => row.id);

  const [restoring] = await db
    .select({ value: count() })
    .from(pages)
    .where(
      and(
        eq(pages.siteId, siteId),
        isNull(pages.deletedAt),
        or(eq(pages.status, 'published'), eq(pages.status, 'scheduled')),
      ),
    );
  if (Number(restoring?.value ?? 0) === 0) return;

  const [total] = await db
    .select({ value: count() })
    .from(pages)
    .where(
      and(
        inArray(pages.siteId, ids),
        isNull(pages.deletedAt),
        or(eq(pages.status, 'published'), eq(pages.status, 'scheduled')),
      ),
    );
  const used = Number(total?.value ?? 0);
  if (used > scope.limits.pages) {
    throw new PlanLimitError(
      `Published page limit reached (${used}/${scope.limits.pages}). Unpublish pages before restoring this content.`,
    );
  }
}

/** Check a whole publishing session before its first write. */
export async function assertPublishingSessionWithinPlan(
  db: Database,
  siteId: string,
  livePages: readonly { id: string; status: string }[],
): Promise<void> {
  const newIds = livePages.filter((p) => !countsTowardPageLimit(p.status)).map((p) => p.id);
  if (newIds.length === 0) return;
  const [site] = await db
    .select({ ownerId: sites.ownerId, settings: sites.settings })
    .from(sites)
    .where(and(eq(sites.id, siteId), isNull(sites.deletedAt)))
    .limit(1);
  if (!site || isConsultation(site.settings)) return;
  const scope = await resolveContentPlan(db, site.ownerId);
  if (scope.limits.pages === null) return;

  const siteRows = await db
    .select({ id: sites.id, settings: sites.settings })
    .from(sites)
    .where(
      and(
        isNull(sites.deletedAt),
        ne(sites.status, 'archived'),
        scope.memberIds === null ? undefined : inArray(sites.ownerId, scope.memberIds),
      ),
    );
  const ids = siteRows.filter((row) => !isConsultation(row.settings)).map((row) => row.id);
  if (ids.length === 0) return;
  const [result] = await db
    .select({ value: count() })
    .from(pages)
    .where(
      and(
        inArray(pages.siteId, ids),
        isNull(pages.deletedAt),
        or(eq(pages.status, 'published'), eq(pages.status, 'scheduled')),
      ),
    );
  const used = Number(result?.value ?? 0);
  if (used + newIds.length > scope.limits.pages) {
    throw new PlanLimitError(
      `Published page limit reached (${used}/${scope.limits.pages}). Unpublish a page or upgrade your plan.`,
    );
  }
}

/** Scheduled publishing callback for cleanup jobs. Blocked pages stay scheduled. */
export function scheduledPagePlanCheck(getDb: () => unknown) {
  return async (page: { id: string; siteId: string }): Promise<boolean> => {
    try {
      await assertPageWithinPlan(getDb() as Database, page.siteId, page.id, 'published');
      return true;
    } catch (error) {
      if (error instanceof PlanLimitError) return false;
      throw error;
    }
  };
}
