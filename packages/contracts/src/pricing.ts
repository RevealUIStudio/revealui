/**
 * @revealui/contracts/pricing
 *
 * Admin/server catalog: public subscriptions + leftover perpetual SKUs
 * (Agency / Enterprise perpetual) kept for mint/display of already-issued
 * keys. Those leftovers are not buyable. Marketing must import
 * `@revealui/contracts/public-catalog` instead so leftover SKUs cannot
 * ship in the public JS bundle.
 *
 * @packageDocumentation
 */

export {
  BOOK_INTRO_HREF,
  CONSULTATION_PRICE,
  ENTERPRISE_SALES_HREF,
  isPublicPerpetualCatalogName,
  LAUNCH_PACKAGE_PRICE,
  type LicenseTierId,
  OWNER_EDITION_PRICE,
  OWNER_EDITION_RENEWAL,
  PAID_TIER_SUPPORT,
  type PerpetualTier,
  PILOT_PRICE,
  PILOT_SERVICE_ID,
  PROOF_SPRINT_PRICE,
  PROOF_SPRINT_SERVICE_ID,
  type PricingResponse,
  PUBLIC_PERPETUAL_NAMES,
  PUBLIC_PERPETUAL_TIERS,
  perpetualLicenseSignupPath as publicPerpetualLicenseSignupPath,
  type ServiceOffering,
  SUBSCRIPTION_TIERS,
  type SubscriptionTier,
} from './public-catalog.js';

import { PLAN_LIMITS, type PlanLimitId } from './plan-limits.js';
import {
  BOOK_INTRO_HREF,
  CONSULTATION_PRICE,
  ENTERPRISE_SALES_HREF,
  LAUNCH_PACKAGE_PRICE,
  type LicenseTierId,
  type PerpetualTier,
  PILOT_PRICE,
  PILOT_SERVICE_ID,
  PROOF_SPRINT_SERVICE_ID,
  PUBLIC_PERPETUAL_TIERS,
  resolveSubscriptionSales,
  type ServiceOffering,
  SUBSCRIPTION_TIERS,
  type SubscriptionTier,
} from './public-catalog.js';

// =============================================================================
// License Tier Type
// =============================================================================

// =============================================================================
// Feature Flag Key (mirrors @revealui/core/features, defined here to avoid
// circular dependency since core depends on contracts, not the reverse)
// =============================================================================

export type FeatureFlagKey =
  | 'aiLocal'
  | 'ai'
  | 'aiMemory'
  | 'mcp'
  | 'payments'
  | 'advancedSync'
  | 'dashboard'
  | 'customDomain'
  | 'analytics'
  | 'aiInference'
  | 'auditLog'
  | 'multiTenant'
  | 'whiteLabel'
  | 'sso'
  | 'vaultDesktop'
  | 'vaultRotation'
  | 'devkitProfiles';

// =============================================================================
// Tier Display Constants
// =============================================================================

export const TIER_LABELS: Record<LicenseTierId, string> = {
  free: 'Free (OSS)',
  pro: 'Pro',
  max: 'Max',
  enterprise: 'Enterprise',
};

export const TIER_COLORS: Record<LicenseTierId, string> = {
  free: 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  pro: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400',
  max: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-400',
  enterprise: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400',
};

// =============================================================================
// Feature Labels (human-readable names for FeatureFlags keys)
// =============================================================================

export const FEATURE_LABELS: Record<FeatureFlagKey, string> = {
  aiLocal: 'Local AI (Inference Snaps, Ollama)',
  ai: 'AI Agents',
  aiMemory: 'AI Memory',
  mcp: 'MCP Framework',
  payments: 'Built-in Payments',
  advancedSync: 'Advanced Real-time Sync',
  dashboard: 'Monitoring Dashboard',
  customDomain: 'Custom Domain Mapping',
  analytics: 'Analytics & Tracking',
  aiInference: 'Open-Model Inference (Snaps, Ollama, Harness)',
  auditLog: 'Audit receipts (signed log + downloadable Merkle roots)',
  multiTenant: 'Multi-site Content Management',
  whiteLabel: 'White-label Branding (managed setup)',
  sso: 'Enterprise SSO (OIDC / SAML)',
  vaultDesktop: 'RevVault Desktop App',
  vaultRotation: 'RevVault Rotation Engine',
  devkitProfiles: 'Dev environment profiles',
};

// =============================================================================
// Tier Limits
// =============================================================================

export * from './plan-limits.js';

export interface TierLimits {
  /** Compatibility value: 1 root domain + 2 subdomains on Free; null = unlimited. */
  sites: number | null;
  /** Compatibility field for team seats. null = unlimited. */
  users: number | null;
  /** Hosted metered agent tasks. Self-hosted agent tasks are unlimited. */
  agentTasks: number | null;
  apiRequestsPerMinute: number;
  rootDomains: number | null;
  subdomains: number | null;
  pages: number | null;
  teamSeats: number | null;
  selfHostedAgentTasks: number | null;
  extraRootDomainsAllowed: boolean;
}

function tierLimits(
  plan: PlanLimitId,
  agentTasks: number | null,
  apiRequestsPerMinute: number,
): TierLimits {
  const limits = PLAN_LIMITS[plan];
  const sites =
    limits.subdomains === null || limits.rootDomains === null
      ? null
      : limits.rootDomains + limits.subdomains;
  return { sites, users: limits.teamSeats, agentTasks, apiRequestsPerMinute, ...limits };
}

export const TIER_LIMITS: Record<LicenseTierId, TierLimits> = {
  free: tierLimits('free', 0, 200),
  pro: tierLimits('pro', 10_000, 300),
  // Retired Max subscription: folded into Pro, keeping its higher hosted task quota.
  max: tierLimits('max', 50_000, 600),
  enterprise: tierLimits('enterprise', null, 1_000),
};

/**
 * Legacy site cap for perpetual license JWTs.
 * New Owner Edition keys omit maxSites and derive their limits from the plan.
 * Already-issued keys keep their signed claims and still verify.
 *
 * `null` = omit maxSites on the JWT (unlimited).
 */
export function perpetualMaxSitesForTier(tier: 'pro' | 'max' | 'enterprise'): number | null {
  // Retired Agency Perpetual keeps its original client deployment grant, so
  // that existing grant remains distinguishable from a plain Owner Edition.
  if (tier === 'max') return 10;
  return null;
}

// =============================================================================
// Credit Bundles (Track B) — not a public catalog. Admin/server leftover.
// =============================================================================

export interface CreditBundle {
  name: string;
  tasks: string;
  price?: string;
  priceNote?: string;
  costPer?: string;
  description: string;
  highlighted: boolean;
}

export const CREDIT_BUNDLES: CreditBundle[] = [
  {
    name: 'Starter',
    tasks: '10,000',
    description: 'Top up any plan. Never expires.',
    highlighted: false,
  },
  {
    name: 'Standard',
    tasks: '60,000',
    description: '17% cheaper per task vs Starter.',
    highlighted: true,
  },
  {
    name: 'Scale',
    tasks: '350,000',
    description: '29% cheaper per task vs Starter.',
    highlighted: false,
  },
];

// =============================================================================
// Founder-led Professional Services (Track D)
//
// Scope: public studio menu on revealuistudio.com. Consultation, Pilot,
// Launch. Architecture work happens inside Launch. It is not a public SKU.
// Hour and Architecture Review are not public middle SKUs. The $1,500 list
// is retired. Proof Sprint is the retired public name for Pilot.
// These are NOT the product-catalog offerings. The product /pricing page
// sells licenses only (Free / Pro / Max / Enterprise + Perpetual Pro).
// Studio SKUs live on revealuistudio.com and in
// apps/marketing/app/content/for-operators.ts (not rendered on /pricing).
// Canonical Consultation / Pilot / Launch prices are owned here.
// Leftover studio surfaces import them rather than re-authoring.
// Locked 2026-09-22. Adapter includes locked 2026-09-26.
// =============================================================================

export const FOUNDER_SERVICE_OFFERINGS: ServiceOffering[] = [
  {
    id: 'consultation',
    name: 'Consultation',
    price: CONSULTATION_PRICE,
    description:
      'One-on-one time with the founder who built RevealUI. Path A is the default. Path B if you ask. You leave with a denser living pack and a share URL. Tax is $0. Scope a Pilot or Launch, or pair on a specific problem.',
    includes: [
      'Path A by default, Path B if you ask',
      'Denser living pack and a share URL',
      'Scheduled video call with screen sharing',
      'Follow-up notes and action items',
    ],
    deliverable: 'Denser living pack, share URL, and written follow-up notes',
    cta: 'Book a Consultation',
    ctaHref: BOOK_INTRO_HREF,
  },
  {
    id: PILOT_SERVICE_ID,
    name: 'Pilot',
    price: PILOT_PRICE,
    description:
      'One site and one receipted action you operate. Includes 1 Adapter. Credits 100% to Launch if you start Launch within 45 days of Pilot start.',
    includes: [
      'One site',
      'One receipted action you operate',
      '1 Adapter included',
      'Full credit toward Launch if you start Launch within 45 days of Pilot start',
    ],
    deliverable: 'A working site and one receipted action on your accounts',
    cta: 'Book a Consultation',
    ctaHref: BOOK_INTRO_HREF,
  },
  {
    id: 'launch-package',
    name: 'Launch',
    price: LAUNCH_PACKAGE_PRICE,
    description:
      'Go from zero to production. Architecture stays inside this engagement, with a runbook and 30 days of async stabilization. I set up your RevealUI instance, configure your content model, deploy, and hand you the keys.',
    includes: [
      'Architecture, schema, and security work inside Launch (not a separate SKU)',
      'Up to 3 Adapters included',
      'Runbook',
      '30 days of async stabilization',
      'RevealUI project setup and configuration',
      'Content schema design for your use case',
      'Deployment with custom domain',
    ],
    deliverable: 'Production-ready deployment, runbook, and 30 days of async stabilization',
    cta: 'Book a Consultation',
    ctaHref: BOOK_INTRO_HREF,
  },
];

/** Map a catalog id, including the retired proof-sprint key, onto the current id. */
export function canonicalFounderServiceId(id: string): string {
  if (id === PROOF_SPRINT_SERVICE_ID) return PILOT_SERVICE_ID;
  return id;
}

/** Resolve a founder service by current id or the retired proof-sprint alias. */
export function findFounderServiceOffering(id: string): ServiceOffering | undefined {
  const canonicalId = canonicalFounderServiceId(id);
  return FOUNDER_SERVICE_OFFERINGS.find((offering) => offering.id === canonicalId);
}

// Leftover Track C SKUs for admin/server checkout only. Marketing must not
// import this array — use PUBLIC_PERPETUAL_TIERS.
export const PERPETUAL_TIERS: PerpetualTier[] = [
  ...PUBLIC_PERPETUAL_TIERS,
  {
    name: 'Agency Perpetual',
    description:
      'Retired Dec 1, 2026. Retained only for display of already-issued keys (up to 10 sites).',
    features: [
      'Retired SKU (already-issued keys only)',
      'Up to 10 client deployments',
      'Retained for already-issued license verification',
    ],
    renewal: 'Retired SKU; new one-time licenses use RevealUI Owner Edition ($380/yr renewal)',
    cta: 'Contact sales',
    ctaHref: ENTERPRISE_SALES_HREF,
    comingSoon: false,
  },
  {
    name: 'Enterprise Perpetual',
    description:
      'Retired Dec 1, 2026. Enterprise is inquire only; retained only for already-issued keys.',
    features: [
      'Retired SKU (already-issued keys only)',
      'Enterprise is license, inquire only',
      'Retained for already-issued license verification',
    ],
    renewal: 'Retired SKU; inquire for Enterprise license terms',
    cta: 'Contact sales',
    ctaHref: 'https://revealui.com/contact',
    comingSoon: false,
  },
];

// =============================================================================
// Helper: get tiers from current upward (for upgrade prompts)
// =============================================================================

const TIER_RANK: Record<LicenseTierId, number> = {
  free: 0,
  pro: 1,
  max: 2,
  enterprise: 3,
};

export function getTiersFromCurrent(currentTier: LicenseTierId): SubscriptionTier[] {
  const currentRank = TIER_RANK[currentTier];
  return SUBSCRIPTION_TIERS.filter((t) => TIER_RANK[t.id] > currentRank);
}

/**
 * Unattended Stripe *subscription* checkout is Pro and Max only.
 * Enterprise subscription is sales-assisted — UI and API must use
 * {@link ENTERPRISE_SALES_HREF}. Perpetual buy uses
 * {@link allowsUnattendedPerpetualCheckout} (Pro only).
 */
export function allowsUnattendedCheckout(tier: LicenseTierId): boolean {
  return resolveSubscriptionSales(tier).kind === 'self-serve';
}

/**
 * Unattended one-time checkout keep-list. RevealUI Owner Edition ($1,900 one-time,
 * checkout tier `pro`) is the only self-serve one-time SKU. Retired Agency (`max`)
 * and Enterprise perpetual stay in {@link PERPETUAL_TIERS} for already-issued keys.
 */
export function allowsUnattendedPerpetualCheckout(tier: LicenseTierId): boolean {
  return tier === 'pro';
}

/** Buy hop keep-list. Leftover agency/enterprise SKUs are display-only. */
export function isBuyablePerpetualLicenseSku(sku: PerpetualLicenseSku): sku is 'pro' {
  return sku === 'pro';
}

/** Parse leftover URLs for existing-license labels. Buy hops must filter. */
export function parseBuyablePerpetualLicenseSku(raw: string | null): 'pro' | null {
  const sku = parsePerpetualLicenseSku(raw);
  return sku !== null && isBuyablePerpetualLicenseSku(sku) ? sku : null;
}

/**
 * Public perpetual SKU on marketing → admin signup (`?license=`).
 * Distinct from subscription `?plan=` so a Buy click cannot start a trial.
 * Agency maps to checkout tier `max` (Agency Perpetual is Max-tier).
 */
export type PerpetualLicenseSku = 'pro' | 'agency' | 'enterprise';

export function parsePerpetualLicenseSku(raw: string | null): PerpetualLicenseSku | null {
  if (raw === 'pro' || raw === 'agency' || raw === 'enterprise') return raw;
  if (raw === 'max') return 'agency';
  return null;
}

export function perpetualLicenseLabel(sku: PerpetualLicenseSku): string {
  if (sku === 'pro') return 'RevealUI Owner Edition';
  if (sku === 'agency') return 'Agency Perpetual (retired)';
  return 'Enterprise Perpetual (retired)';
}

export function perpetualLicenseSignupPath(sku: PerpetualLicenseSku): string {
  return `https://admin.revealui.com/signup?license=${sku}`;
}

export function perpetualLicenseCheckoutPath(sku: PerpetualLicenseSku): string {
  return `/account/license?license=${sku}`;
}

export function perpetualLicenseCheckoutTier(
  sku: PerpetualLicenseSku,
): Exclude<LicenseTierId, 'free'> {
  if (sku === 'agency') return 'max';
  return sku;
}

export function getTierLabel(tier: LicenseTierId): string {
  return TIER_LABELS[tier];
}

export function getTierColor(tier: LicenseTierId): string {
  return TIER_COLORS[tier];
}
