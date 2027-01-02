/**
 * Public product catalog. Marketing may import this module only.
 *
 * Leftover admin SKUs stay in `./pricing.ts` and must not appear here.
 *
 * @packageDocumentation
 */

export type LicenseTierId = 'free' | 'pro' | 'max' | 'enterprise';

export interface SubscriptionTier {
  id: LicenseTierId;
  name: string;
  price?: string;
  period?: string;
  annualPrice?: string;
  annualPeriod?: string;
  description: string;
  features: string[];
  cta: string;
  ctaHref: string;
  highlighted: boolean;
  /** Internal: sold only through Contact sales with a custom quote. */
  inquireOnly?: boolean;
  /** Internal: available through unattended self-serve checkout. */
  selfServeCheckout?: boolean;
  /** Internal: free tier with neither self-serve checkout nor sales inquiry. */
  freeTier?: boolean;
}

export interface PerpetualTier {
  name: string;
  price?: string;
  priceNote?: string;
  renewal?: string;
  description: string;
  features: string[];
  cta: string;
  ctaHref: string;
  comingSoon: boolean;
}

export interface ServiceOffering {
  id: string;
  name: string;
  price?: string;
  priceNote?: string;
  description: string;
  includes: string[];
  deliverable: string;
  cta: string;
  ctaHref: string;
}

export interface PricingResponse {
  subscriptions: SubscriptionTier[];
  credits: Array<{
    name: string;
    tasks: string;
    price?: string;
    priceNote?: string;
    costPer?: string;
    description: string;
    highlighted: boolean;
  }>;
  perpetual: PerpetualTier[];
  services: ServiceOffering[];
}

/**
 * Locked email support line. It is scoped: Care clients and Owner Edition while
 * renewed. Do not restate a bare "replies within 1 business day" anywhere else.
 */
export const SCOPED_EMAIL_SUPPORT =
  'Email support: replies within 1 business day for Care and for Owner Edition while renewed.' as const;

/**
 * Prospective paid-support policy, shared by catalog and published policy pages.
 * The revision identifies the text; publication, not this date, starts its scope.
 * It does not rewrite commitments in an earlier accepted agreement.
 */
export const PAID_SUPPORT_POLICY = {
  revision: '2026-12-01',
  summary:
    'Support response time: replies within 1 business day for Care and for Owner Edition while renewed.',
  standardResponse:
    'Support response time: replies within 1 business day for Care and for Owner Edition while renewed.',
  emailResponse: SCOPED_EMAIL_SUPPORT,
  priorityResponse: 'Care clients get priority support during business hours.',
  infrastructure: 'You run it on your infrastructure. Care includes monitoring and incident help.',
  transition: 'If you signed before this change, your current terms apply until renewal.',
  coverage:
    'RevealUI Studio is operated by one person, with no backup support staff or on-call rotation. These response times are targets, not guaranteed response times or guaranteed coverage.',
  applicability:
    'This support policy (revision 2026-12-01) applies to new purchases made after it is published. Agreements accepted before publication retain their stated support commitments; this policy does not reduce them.',
} as const;

/** Scoped email-channel line. Pro and Max cards do not use it; they list community support. Care adds priority support during business hours. */
export const PAID_TIER_SUPPORT = PAID_SUPPORT_POLICY.emailResponse;

export const SUBSCRIPTION_TIERS: SubscriptionTier[] = [
  {
    id: 'free',
    name: 'Free (OSS)',
    inquireOnly: false,
    selfServeCheckout: false,
    freeTier: true,
    description: 'Build with the free core on your infrastructure.',
    features: [
      'Admin collections for offers and pages you ship (not a Contents/Videos CMS SKU)',
      '1 root domain + 2 subdomains (up to 10 pages)',
      'Unlimited team seats',
      'Session-based auth',
      'Basic real-time sync',
      'Local AI inference (open-model runtimes)',
      'Community support',
      'Full source code access',
    ],
    cta: 'Start free',
    ctaHref: 'https://admin.revealui.com/signup',
    highlighted: false,
  },
  {
    id: 'pro',
    name: 'Pro',
    inquireOnly: false,
    selfServeCheckout: true,
    freeTier: false,
    description: 'Add agent features and higher limits to your runtime.',
    features: [
      'Admin collections for offers and pages you ship (not a Contents/Videos CMS SKU)',
      '1 root domain (unlimited subdomains & pages)',
      'Unlimited team seats',
      'Session-based auth',
      'AI agents (local + cloud via RevealUI harness)',
      'Full AI memory (working + episodic + vector)',
      'Signed audit log plus downloadable Merkle roots you verify offline',
      'Built-in payments processor integration',
      'Full real-time sync',
      'Monitoring dashboard',
      'Custom domain mapping',
      '10,000 agent tasks/month included',
      'RevVault desktop app (encrypted secret management)',
      'RevVault rotation engine (automated credential lifecycle)',
      'Community support',
      'Full source code access',
    ],
    cta: 'Start your 7-day free trial',
    ctaHref: 'https://admin.revealui.com/signup?plan=pro',
    highlighted: true,
  },
  {
    id: 'max',
    name: 'Max',
    inquireOnly: false,
    selfServeCheckout: true,
    freeTier: false,
    description: 'Unattended inference and higher limits.',
    features: [
      'Everything in Pro',
      '1 root domain (unlimited subdomains & pages)',
      'Unlimited team seats',
      'Unattended inference (open-model inference configuration)',
      '50,000 agent tasks/month included',
      'Community support',
      'Full source code access',
    ],
    cta: 'Start your 7-day free trial',
    ctaHref: 'https://admin.revealui.com/signup?plan=max',
    highlighted: false,
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    inquireOnly: true,
    selfServeCheckout: false,
    freeTier: false,
    description: 'Discuss licensing for larger deployments and your requirements.',
    features: [
      'Everything in Max',
      'Multi-domain (unlimited subdomains & pages)',
      'Unlimited team seats',
      'Session-based auth + OAuth',
      'Supported open-model configurations',
      'Unlimited agent tasks',
      'Support scope agreed before purchase',
      'Annual pricing available',
      'Full source code access',
    ],
    cta: 'Contact sales',
    ctaHref: 'https://revealui.com/contact',
    highlighted: false,
  },
];

export type SubscriptionSalesResolution =
  | { kind: 'inquire-only' }
  | { kind: 'self-serve' }
  | { kind: 'free' }
  | { kind: 'invalid'; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the canonical tier configuration. Any ambiguity is invalid. */
export function resolveSubscriptionSales(tierId: string): SubscriptionSalesResolution {
  const entries: readonly unknown[] = SUBSCRIPTION_TIERS;
  const matches = entries.filter(isRecord).filter((tier) => tier.id === tierId);
  if (matches.length === 0) {
    return { kind: 'invalid', reason: 'subscription tier configuration is missing' };
  }
  if (matches.length !== 1) {
    return { kind: 'invalid', reason: 'subscription tier configuration is duplicated' };
  }
  const tier = matches[0];
  if (!isRecord(tier)) {
    return { kind: 'invalid', reason: 'subscription tier configuration is missing' };
  }
  for (const flag of ['inquireOnly', 'selfServeCheckout', 'freeTier'] as const) {
    if (!Object.hasOwn(tier, flag)) {
      return { kind: 'invalid', reason: `subscription tier flag ${flag} is missing` };
    }
    if (typeof tier[flag] !== 'boolean') {
      return { kind: 'invalid', reason: `subscription tier flag ${flag} is not a boolean` };
    }
  }
  const selected = [tier.inquireOnly, tier.selfServeCheckout, tier.freeTier].filter(Boolean).length;
  if (selected !== 1) {
    return { kind: 'invalid', reason: 'subscription tier sales flags conflict' };
  }
  if (tier.inquireOnly === true) {
    for (const field of ['price', 'period', 'annualPrice', 'annualPeriod'] as const) {
      if (tier[field] !== undefined) {
        return { kind: 'invalid', reason: `inquire-only tier conflicts with catalog ${field}` };
      }
    }
    return { kind: 'inquire-only' };
  }
  if (tier.selfServeCheckout === true) return { kind: 'self-serve' };
  return { kind: 'free' };
}

/** Preserve the public pricing response by removing internal sales flags. */
export function toPublicSubscriptionTier(tier: SubscriptionTier): SubscriptionTier {
  const {
    inquireOnly: _inquireOnly,
    selfServeCheckout: _selfServeCheckout,
    freeTier: _freeTier,
    ...publicTier
  } = tier;
  return publicTier;
}

/** Public + in-app Enterprise door. Not a Stripe checkout session. */
export const ENTERPRISE_SALES_HREF = 'https://revealui.com/contact' as const;

/** Founder intro booking. Google Calendar appointments only. */
export const BOOK_INTRO_HREF =
  'https://calendar.google.com/calendar/u/0/appointments/schedules/AcZssZ21UZVcuYp7yO32rZmhyUvZFDJcvles81E9edGNFwSUP8SHEVzGvq0gKgNFo7q04YS5i-12ZE5P' as const;

/** Studio Consultation on revealuistudio.com. Not a revealui.com catalog SKU. Tax $0. */
export const CONSULTATION_PRICE = '$300' as const;

/**
 * Studio Pilot price on revealuistudio.com. Not a revealui.com catalog SKU.
 * The $1,500 list is retired. Includes 1 Adapter.
 * 100% credit toward Launch within 45 days of Pilot start.
 */
export const PILOT_PRICE = '$3,997' as const;

/** Catalog id for the Pilot engagement. */
export const PILOT_SERVICE_ID = 'pilot' as const;

/**
 * @deprecated use PILOT_PRICE. Retired public name for the same $3,997 amount.
 * Kept so existing imports keep working during the agency migration.
 */
export const PROOF_SPRINT_PRICE = PILOT_PRICE;

/**
 * @deprecated use PILOT_SERVICE_ID. Retired catalog id.
 * findFounderServiceOffering still accepts this value.
 */
export const PROOF_SPRINT_SERVICE_ID = 'proof-sprint' as const;

/**
 * Studio Launch on revealuistudio.com. Not a revealui.com catalog SKU.
 * Architecture stays inside this offer. The $7,500 list is retired (2026-09-22).
 */
export const LAUNCH_PACKAGE_PRICE = '$14,500' as const;

/**
 * RevealUI Owner Edition is $1,900 one-time with $380/yr renewal (Dec 1, 2026 lock).
 * Replaces retired Pro Perpetual ($1,499).
 */
export const OWNER_EDITION_PRICE = '$1,900' as const;
export const OWNER_EDITION_RENEWAL = '$380/yr' as const;

export function perpetualLicenseSignupPath(sku: 'pro'): string {
  return `https://admin.revealui.com/signup?license=${sku}`;
}

/**
 * Public catalog one-time license names for GET /api/pricing and /pricing.
 * RevealUI Owner Edition is the only public one-time license buy.
 */
export const PUBLIC_PERPETUAL_NAMES = ['RevealUI Owner Edition'] as const;

export function isPublicPerpetualCatalogName(name: string): boolean {
  return (PUBLIC_PERPETUAL_NAMES as readonly string[]).includes(name);
}

export {
  consultationSessionBuyerCopy,
  DEFAULT_MEETING_VENDOR_ID,
  emptyMeetingSessionRef,
  isNakedJoinUrl,
  type MeetingBundleFields,
  type MeetingDeliveryCard,
  type MeetingSessionRef,
  toMeetingBundleFields,
  toMeetingDeliveryCard,
} from './meeting-vendor.js';

/** Standalone public perpetual catalog. Do not derive this from leftover SKUs. */
export const PUBLIC_PERPETUAL_TIERS: PerpetualTier[] = [
  {
    name: 'RevealUI Owner Edition',
    description:
      'One-time, self-hosted license for your domain: built and licensed for your domain, yours to keep.',
    features: [
      'Includes Pro and Max on one licensed domain',
      'Up to 15 sites, 100 users, and 50,000 agent tasks a month',
      'The first year of updates and email support is included',
      PAID_TIER_SUPPORT,
    ],
    renewal: '$380/yr to renew',
    cta: 'Contact sales',
    ctaHref: ENTERPRISE_SALES_HREF,
    comingSoon: false,
  },
];
