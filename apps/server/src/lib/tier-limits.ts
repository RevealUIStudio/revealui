/**
 * Hosted-tier resource limits, derived from the shared plan limits.
 *
 * Team seats are unlimited on every tier: an omitted maxUsers means unlimited,
 * including for the database membership trigger. maxSites remains only as a
 * compatibility value for Free (1 root domain + 2 subdomains).
 *
 * maxAgentTasks remains the hosted metered task quota. Self-hosted agent tasks
 * are unlimited on every tier.
 */

import { PLAN_LIMITS, type PlanLimits } from '@revealui/contracts/pricing';

export type HostedTierId = 'free' | 'pro' | 'max' | 'enterprise';

export interface HostedTierLimits {
  maxSites?: number;
  maxUsers?: number;
  maxAgentTasks?: number;
  /** null = unlimited. */
  maxRootDomains?: number | null;
  /** null = unlimited. */
  maxSubdomains?: number | null;
  /** Published pages. null = unlimited. */
  maxPages?: number | null;
  /** Server-granted extra root domains for Owner Edition, Pilot, or Launch. */
  extraRootDomains?: number;
}

export function toHostedDomainLimits(
  plan: PlanLimits,
): Pick<HostedTierLimits, 'maxSites' | 'maxRootDomains' | 'maxSubdomains' | 'maxPages'> {
  return {
    ...(plan.rootDomains !== null && plan.subdomains !== null
      ? { maxSites: plan.rootDomains + plan.subdomains }
      : {}),
    maxRootDomains: plan.rootDomains,
    maxSubdomains: plan.subdomains,
    maxPages: plan.pages,
  };
}

export function getHostedLimitsForTier(tier: HostedTierId): HostedTierLimits {
  if (tier === 'enterprise') {
    return {
      ...toHostedDomainLimits(PLAN_LIMITS.enterprise),
      maxAgentTasks: Number.MAX_SAFE_INTEGER,
    };
  }
  // Retired Max is folded into Pro. Existing Max subscriptions keep their
  // higher hosted task quota.
  if (tier === 'max') return { ...toHostedDomainLimits(PLAN_LIMITS.max), maxAgentTasks: 50_000 };
  if (tier === 'pro') return { ...toHostedDomainLimits(PLAN_LIMITS.pro), maxAgentTasks: 10_000 };
  return { ...toHostedDomainLimits(PLAN_LIMITS.free), maxAgentTasks: 0 };
}

/**
 * JWT compatibility claims for perpetual (one-time) license mints.
 * Owner Edition and Enterprise omit caps. Retired Agency Perpetual keeps its
 * original 10 client deployments so that grant stays distinguishable.
 */
export function getPerpetualLicenseMintLimits(
  tier: HostedTierId,
): Pick<HostedTierLimits, 'maxSites' | 'maxUsers'> {
  if (tier === 'max') return { maxSites: 10 };
  return {};
}

/**
 * Read-time upgrade of a stored limits object. Existing rows are not rewritten;
 * their legacy site and team seat caps are replaced by the current plan.
 * Hosted agent task metering and cost controls are preserved.
 */
export function effectiveStoredLimits(
  tier: HostedTierId | string,
  stored: Record<string, unknown> | HostedTierLimits | null | undefined,
): HostedTierLimits {
  const known: HostedTierId =
    tier === 'pro' || tier === 'max' || tier === 'enterprise' ? tier : 'free';
  const current = getHostedLimitsForTier(known);
  const old = (stored ?? {}) as Record<string, unknown>;
  const result: HostedTierLimits = { ...current };
  if (typeof old.maxAgentTasks === 'number') {
    result.maxAgentTasks = old.maxAgentTasks;
  } else if (known !== 'enterprise' && Object.keys(old).length === 0) {
    // Preserve the absence of a stored hosted quota so the caller keeps its
    // existing fallback behavior.
    const { maxAgentTasks: _unused, ...withoutQuota } = result;
    return withoutQuota;
  }
  return result;
}
