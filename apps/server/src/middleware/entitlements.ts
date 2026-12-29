/**
 * Request-scoped account entitlements middleware.
 *
 * This is an additive bridge toward account-level hosted entitlements.
 * It does not replace legacy license gates yet. It attaches the best-known
 * account, membership, and entitlement context to the request.
 */

import {
  ensurePlatformOperatorEntitlement,
  isPlatformOperatorUser,
  type PlatformOperatorUserView,
} from '@revealui/auth/platform-operator';
import { getConfiguredStripeMode } from '@revealui/config/stripe-mode';
import { detectDeploymentMode, getExplicitDeploymentMode } from '@revealui/core/deployment-mode';
import { getFeaturesForTier } from '@revealui/core/features';
import { logger } from '@revealui/core/observability/logger';
import { getClient } from '@revealui/db';
import { accountEntitlements } from '@revealui/db/schema';
import { and, eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { isHostedEntitlementUsable } from '../lib/hosted-entitlement.js';
import { resolveActiveMembership } from '../lib/resolve-membership.js';
import { effectiveStoredLimits, type HostedTierLimits } from '../lib/tier-limits.js';

export interface EntitlementContext {
  userId: string | null;
  accountId: string | null;
  membershipRole: string | null;
  subscriptionStatus: string | null;
  /**
   * When the paid grace window ends for a renewing subscription (past_due /
   * canceled). Revocation never receives grace. Read at request
   * time so enforcement does not depend on the sweep-grace-periods cron.
   */
  graceUntil: Date | null;
  tier: 'free' | 'pro' | 'max' | 'enterprise';
  features: Record<string, boolean>;
  limits: HostedTierLimits;
  resolvedAt: Date;
}

function toFeatureRecord(features: object | null | undefined): Record<string, boolean> {
  if (!features) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(features).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === 'boolean',
    ),
  );
}

function createFreeEntitlements(userId: string | null): EntitlementContext {
  return {
    userId,
    accountId: null,
    membershipRole: null,
    subscriptionStatus: null,
    graceUntil: null,
    tier: 'free',
    features: {},
    limits: {},
    resolvedAt: new Date(),
  };
}

export const entitlementMiddleware = (): MiddlewareHandler => {
  return async (c, next) => {
    const user = c.get('user') as PlatformOperatorUserView | undefined;
    const userId = user?.id ?? null;

    if (!userId) {
      c.set('entitlements', createFreeEntitlements(null));
      await next();
      return;
    }

    const db = getClient();
    // Preferred workspace: tenant middleware context, then X-Tenant-ID / X-Account-ID.
    // resolveActiveMembership only admits accounts the user actually belongs to.
    const tenant = c.get('tenant') as { id?: string } | undefined;
    const preferredAccountId =
      tenant?.id?.trim() ||
      c.req.header('X-Tenant-ID')?.trim() ||
      c.req.header('X-Account-ID')?.trim() ||
      null;

    const membership = await resolveActiveMembership(db, userId, preferredAccountId);

    if (!membership?.accountId) {
      c.set('entitlements', createFreeEntitlements(userId));
      await next();
      return;
    }

    if (isPlatformOperatorUser(user)) {
      // Resolve the operator's owner workspace inside the helper. Never pass
      // the request tenant (X-Tenant-ID / member membership) — that would
      // grant Enterprise onto a customer account.
      try {
        await ensurePlatformOperatorEntitlement({ userId });
      } catch (err) {
        logger.error('[entitlements] platform operator grant failed (non-fatal)', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const [entitlement] = await db
      .select({
        tier: accountEntitlements.tier,
        status: accountEntitlements.status,
        graceUntil: accountEntitlements.graceUntil,
        features: accountEntitlements.features,
        limits: accountEntitlements.limits,
        source: accountEntitlements.source,
        cogsBreakerTrippedAt: accountEntitlements.cogsBreakerTrippedAt,
      })
      .from(accountEntitlements)
      .where(
        and(
          eq(accountEntitlements.accountId, membership.accountId),
          eq(accountEntitlements.mode, getConfiguredStripeMode()),
        ),
      )
      .limit(1);

    const status = entitlement?.status ?? null;
    const graceUntil = entitlement?.graceUntil ?? null;
    const rawTier = (entitlement?.tier as EntitlementContext['tier'] | undefined) ?? 'free';

    // Apply the same status policy as background feature gates. Revocation is
    // immediate; renewal grace expires without depending on a cron transition.
    const unavailable = !isHostedEntitlementUsable(status, graceUntil);
    const effectiveTier: EntitlementContext['tier'] = unavailable ? 'free' : rawTier;

    const cogsTripped = effectiveTier === 'free' && entitlement?.cogsBreakerTrippedAt != null;
    let baseLimits: HostedTierLimits =
      unavailable && entitlement ? effectiveStoredLimits('free', {}) : {};
    if (!unavailable && entitlement) {
      baseLimits = effectiveStoredLimits(effectiveTier, entitlement.limits);
      // Forge sync derives these domain limits from the verified license,
      // which may include purchased extra root domains or a legacy grant.
      if (
        detectDeploymentMode(process.env as Record<string, string | undefined>) === 'forge' &&
        entitlement.source === 'grant' &&
        effectiveTier !== 'free' &&
        effectiveTier !== 'enterprise'
      ) {
        const stored = entitlement.limits;
        if (typeof stored?.maxRootDomains === 'number') {
          baseLimits.maxRootDomains = Math.max(
            baseLimits.maxRootDomains ?? 1,
            stored.maxRootDomains,
          );
        }
      }
    }
    if (getExplicitDeploymentMode() === 'forge') {
      baseLimits.maxAgentTasks = Number.MAX_SAFE_INTEGER;
    }
    const limits =
      cogsTripped && getExplicitDeploymentMode() !== 'forge'
        ? { ...baseLimits, maxAgentTasks: 0 }
        : baseLimits;

    c.set('entitlements', {
      userId,
      accountId: membership.accountId,
      membershipRole: membership.role,
      subscriptionStatus: status,
      graceUntil,
      tier: effectiveTier,
      features: unavailable
        ? {}
        : entitlement?.features && Object.keys(entitlement.features).length > 0
          ? toFeatureRecord(entitlement.features)
          : toFeatureRecord(getFeaturesForTier(effectiveTier)),
      limits,
      resolvedAt: new Date(),
    } satisfies EntitlementContext);

    await next();
  };
};

export function getEntitlementsFromContext(c: {
  get: (key: string) => unknown;
}): EntitlementContext {
  return (c.get('entitlements') as EntitlementContext | undefined) ?? createFreeEntitlements(null);
}
