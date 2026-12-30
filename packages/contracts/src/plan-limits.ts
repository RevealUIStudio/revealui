/**
 * Plan limits locked Dec 27-28, 2026.
 *
 * Teams and self-hosted agent tasks are unlimited on every plan. Content is
 * limited by root domain, subdomain and published page counts. `null` means
 * unlimited. This module is pure and has no regex, so it is safe in any runtime.
 */

import { getDomain } from 'tldts';

/** Maximum extra root domains a single license may grant. */
export const MAX_EXTRA_ROOT_DOMAINS = 10_000;

export type PlanLimitId = 'free' | 'pro' | 'max' | 'owner' | 'pilot' | 'launch' | 'enterprise';

export interface PlanLimits {
  rootDomains: number | null;
  /** Additional subdomains across the plan's root domains. */
  subdomains: number | null;
  /** Published pages across the plan's root domains and subdomains. */
  pages: number | null;
  teamSeats: number | null;
  selfHostedAgentTasks: number | null;
  /** Whether extra root domains can be added to this plan. */
  extraRootDomainsAllowed: boolean;
}

const COMMERCIAL = {
  rootDomains: 1,
  subdomains: null,
  pages: null,
  teamSeats: null,
  selfHostedAgentTasks: null,
} as const;

export const PLAN_LIMITS: Record<PlanLimitId, PlanLimits> = {
  free: {
    rootDomains: 1,
    subdomains: 2,
    pages: 10,
    teamSeats: null,
    selfHostedAgentTasks: null,
    extraRootDomainsAllowed: false,
  },
  pro: { ...COMMERCIAL, extraRootDomainsAllowed: false },
  /** Retired Max is folded into Pro. */
  max: { ...COMMERCIAL, extraRootDomainsAllowed: false },
  owner: { ...COMMERCIAL, extraRootDomainsAllowed: true },
  pilot: { ...COMMERCIAL, extraRootDomainsAllowed: true },
  launch: { ...COMMERCIAL, extraRootDomainsAllowed: true },
  enterprise: {
    rootDomains: null,
    subdomains: null,
    pages: null,
    teamSeats: null,
    selfHostedAgentTasks: null,
    extraRootDomainsAllowed: false,
  },
};

export interface LicenseLimitClaims {
  tier: string;
  perpetual?: boolean;
  domains?: readonly string[];
  maxSites?: number;
  maxUsers?: number;
  /** Extra root domains purchased beyond the included one. */
  extraRootDomains?: number;
  /** Studio license path, when the license was issued for Pilot or Launch. */
  plan?: 'pilot' | 'launch';
}

/** Lower-cased hostname without scheme, path, port or trailing dot. */
export function normalizePlanHostname(raw: string): string {
  let host = raw.trim().toLowerCase();
  const scheme = host.indexOf('://');
  if (scheme >= 0) host = host.slice(scheme + 3);
  host = host.split('/')[0] ?? '';
  host = host.split('?')[0] ?? '';
  host = host.split('#')[0] ?? '';
  host = host.split(':')[0] ?? '';
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('*.')) host = host.slice(2);
  return host;
}

/** Registrable root domain, using the full Public Suffix List including private suffixes. */
export function rootDomainOf(raw: string): string {
  let host = normalizePlanHostname(raw);
  if (!host) return host;
  // Treat Unicode and punycode spellings of the same hostname as one domain.
  if ([...host].some((ch) => ch.charCodeAt(0) > 127)) {
    try {
      host = new URL(`http://${host}`).hostname || host;
    } catch {
      // Keep the normalized input when it is not a valid URL hostname.
    }
  }
  const domain = getDomain(host, { allowPrivateDomains: true });
  // localhost, IP addresses and bare public suffixes remain their own value.
  return domain || host;
}

export function distinctRootDomains(domains: readonly string[] | undefined): string[] {
  const roots = new Set<string>();
  for (const domain of domains ?? []) {
    const root = rootDomainOf(domain);
    if (root && root !== 'localhost' && root !== '127.0.0.1') roots.add(root);
  }
  return [...roots];
}

export function planForLicense(claims: {
  tier: string;
  perpetual?: boolean;
  plan?: 'pilot' | 'launch';
}): PlanLimitId {
  const { tier } = claims;
  if (tier === 'enterprise') return 'enterprise';
  if (tier !== 'pro' && tier !== 'max') return 'free';
  if (claims.plan === 'pilot' || claims.plan === 'launch') return claims.plan;
  if (claims.perpetual) return 'owner';
  return tier === 'max' ? 'max' : 'pro';
}

/**
 * Effective limits for a verified license, old or new.
 * Legacy maxUsers and maxSites claims never reduce the current plan.
 */
export function getPlanLimitsForLicense(
  claims: LicenseLimitClaims | null | undefined,
  storedExtraRootDomains = 0,
): PlanLimits {
  if (!claims) return { ...PLAN_LIMITS.free };
  const plan = planForLicense(claims);
  const limits = { ...PLAN_LIMITS[plan] };
  if (plan === 'free' || plan === 'enterprise') return limits;

  const signedRoots = distinctRootDomains(claims.domains).length;

  // Retired Agency Perpetual keys were sold for up to 10 client deployments.
  // Keep that existing grant; it is larger than the new single-domain minimum.
  if (claims.tier === 'max' && claims.perpetual) {
    limits.rootDomains = Math.max(1, claims.maxSites ?? 10, signedRoots);
    return limits;
  }

  if (limits.extraRootDomainsAllowed) {
    const explicit = Math.max(0, claims.extraRootDomains ?? 0, storedExtraRootDomains);
    limits.rootDomains = 1 + explicit;
    // A signed domains list is trusted. Existing keys that name several root
    // domains keep those domains.
    limits.rootDomains = Math.max(limits.rootDomains, signedRoots);
    return limits;
  }

  // Pro (including retired Max subscriptions) has no extra-domain add-on.
  // A previously issued key that was explicitly signed for several root
  // domains keeps exactly those domains; new Pro mints cannot add them.
  if (signedRoots > 1) limits.rootDomains = signedRoots;
  return limits;
}

/** Returns an error message when a new license request exceeds its plan. */
export function checkNewLicenseDomains(
  claims: LicenseLimitClaims,
  /** Domains of a verified previous key being rotated; those roots may be kept. */
  retainedDomains?: readonly string[],
): string | null {
  const plan = planForLicense(claims);
  if (plan === 'enterprise' && (claims.extraRootDomains ?? 0) > MAX_EXTRA_ROOT_DOMAINS) {
    return `extraRootDomains must not exceed ${MAX_EXTRA_ROOT_DOMAINS}.`;
  }
  if (plan === 'enterprise') return null;
  const requested = distinctRootDomains(claims.domains);
  const roots = requested.length;
  const extra = claims.extraRootDomains ?? 0;
  if (!Number.isInteger(extra) || extra < 0) {
    return 'extraRootDomains must be a non-negative integer.';
  }
  if (extra > MAX_EXTRA_ROOT_DOMAINS) {
    return `extraRootDomains must not exceed ${MAX_EXTRA_ROOT_DOMAINS}.`;
  }
  if (plan === 'free') return roots > 1 || extra > 0 ? 'Free includes 1 root domain.' : null;
  if (claims.tier === 'max' && claims.perpetual && !claims.plan) {
    const clientDeployments = claims.maxSites ?? 10;
    if (extra > 0) return 'Retired Agency Perpetual keys do not take extra root domains.';
    return roots > clientDeployments
      ? 'Too many root domains for the retired Agency Perpetual license.'
      : null;
  }
  if (!PLAN_LIMITS[plan].extraRootDomainsAllowed) {
    const retained = new Set(distinctRootDomains(retainedDomains));
    if (extra === 0 && roots > 1 && requested.every((root) => retained.has(root))) return null;
    if (extra > 0 || roots > 1) {
      return 'Pro includes 1 root domain. Extra root domains are available only for Owner Edition, Pilot, and Launch.';
    }
    return null;
  }
  return null;
}

export interface PlanSite {
  id?: string;
  settings?: unknown;
  status?: string;
}

export interface PlanSiteUsage {
  roots: number;
  subdomains: number;
  rootNames: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Hostnames stored on a site in its existing settings JSON. */
export function siteHostnames(settings: unknown): string[] {
  const s = asRecord(settings);
  const hosts: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const host = normalizePlanHostname(value);
    if (host && !hosts.includes(host)) hosts.push(host);
  };
  add(s.domain);
  add(asRecord(s.consultationDomain).hostname);
  add(asRecord(s.consultationDomainPending).hostname);
  return hosts;
}

/**
 * Count root domains and subdomains.
 * A site without a domain uses the root slot when free, then a subdomain slot.
 * Additional sites that share an existing hostname each use a subdomain slot.
 */
export function measurePlanSites(sites: readonly PlanSite[]): PlanSiteUsage {
  const roots = new Set<string>();
  const subdomains = new Set<string>();
  const locations = new Set<string>();
  let rootOccupied = false;
  let extra = 0;
  const unnamed: PlanSite[] = [];

  for (const site of sites) {
    const s = asRecord(site.settings);
    const hosts = siteHostnames(site.settings);
    const platform = typeof s.subdomain === 'string' ? s.subdomain.toLowerCase() : '';
    if (hosts.length === 0 && !platform) {
      unnamed.push(site);
      continue;
    }
    let added = false;
    for (const host of hosts) {
      const root = rootDomainOf(host);
      roots.add(root);
      if (host === root) rootOccupied = true;
      else subdomains.add(host);
      const key = `host:${host}`;
      if (!locations.has(key)) added = true;
      locations.add(key);
    }
    if (platform) {
      const key = `platform:${platform}`;
      subdomains.add(key);
      if (!locations.has(key)) added = true;
      locations.add(key);
    }
    if (!added) extra += 1;
  }

  if (!rootOccupied && unnamed.length > 0) {
    rootOccupied = true;
    extra += unnamed.length - 1;
  } else {
    extra += unnamed.length;
  }

  return {
    roots: roots.size,
    subdomains: subdomains.size + extra,
    rootNames: [...roots],
  };
}

export type PlanLimitViolation = {
  code: 'root_domain_limit' | 'subdomain_limit' | 'licensed_domain_mismatch' | 'page_limit';
  message: string;
};

/**
 * Check a proposed set of sites.
 * When provided, previous usage lets an existing over-limit account make
 * changes that do not increase usage (for example after a downgrade).
 */
export function checkPlanSites(
  limits: PlanLimits,
  next: readonly PlanSite[],
  previous?: readonly PlanSite[],
  licensedDomains?: readonly string[],
): PlanLimitViolation | null {
  const now = measurePlanSites(next);
  const before = previous ? measurePlanSites(previous) : { roots: 0, subdomains: 0, rootNames: [] };

  if (licensedDomains && licensedDomains.length > 0) {
    const allowed = new Set(distinctRootDomains(licensedDomains));
    if (allowed.size > 0) {
      for (const root of now.rootNames) {
        if (!(allowed.has(root) || before.rootNames.includes(root))) {
          return {
            code: 'licensed_domain_mismatch',
            message: `The domain ${root} is not covered by this license.`,
          };
        }
      }
    }
  }

  if (limits.rootDomains !== null && now.roots > limits.rootDomains && now.roots > before.roots) {
    return {
      code: 'root_domain_limit',
      message:
        `Root domain limit reached (${limits.rootDomains} included). ` +
        (limits.extraRootDomainsAllowed
          ? 'Add an extra root domain to this license to use another root domain.'
          : 'Use a subdomain of your root domain or upgrade your plan.'),
    };
  }
  if (
    limits.subdomains !== null &&
    now.subdomains > limits.subdomains &&
    now.subdomains > before.subdomains
  ) {
    return {
      code: 'subdomain_limit',
      message: `Free includes 1 root domain + ${limits.subdomains} subdomains (up to ${limits.pages ?? 10} pages). Remove a subdomain or upgrade your plan.`,
    };
  }
  return null;
}

/** Shared read policy for account entitlements. Missing and unknown statuses fail closed. */
export function isHostedEntitlementUsable(
  status: string | null | undefined,
  graceUntil: Date | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (status === 'active' || status === 'trialing') return true;
  if (status !== 'past_due' && status !== 'canceled') return false;
  return graceUntil != null && graceUntil.getTime() > nowMs;
}
