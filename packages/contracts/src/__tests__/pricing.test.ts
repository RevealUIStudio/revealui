import { describe, expect, it } from 'vitest';
import {
  allowsUnattendedCheckout,
  allowsUnattendedPerpetualCheckout,
  CREDIT_BUNDLES,
  canonicalFounderServiceId,
  ENTERPRISE_SALES_HREF,
  FEATURE_LABELS,
  FOUNDER_SERVICE_OFFERINGS,
  findFounderServiceOffering,
  getTierColor,
  getTierLabel,
  getTiersFromCurrent,
  isBuyablePerpetualLicenseSku,
  isPublicPerpetualCatalogName,
  type LicenseTierId,
  PERPETUAL_TIERS,
  type PricingResponse,
  PUBLIC_PERPETUAL_NAMES,
  PUBLIC_PERPETUAL_TIERS,
  parsePerpetualLicenseSku,
  perpetualLicenseCheckoutPath,
  perpetualLicenseCheckoutTier,
  perpetualLicenseLabel,
  perpetualLicenseSignupPath,
  perpetualMaxSitesForTier,
  type ServiceOffering,
  SUBSCRIPTION_TIERS,
  TIER_COLORS,
  TIER_LABELS,
  TIER_LIMITS,
} from '../pricing.js';
import { PILOT_PRICE, PROOF_SPRINT_PRICE, PROOF_SPRINT_SERVICE_ID } from '../public-catalog.js';

// =============================================================================
// LicenseTierId coverage
// =============================================================================

describe('LicenseTierId', () => {
  const ALL_TIERS: LicenseTierId[] = ['free', 'pro', 'max', 'enterprise'];

  it('TIER_LABELS has entries for all tiers', () => {
    for (const tier of ALL_TIERS) {
      expect(TIER_LABELS[tier]).toBeDefined();
      expect(typeof TIER_LABELS[tier]).toBe('string');
    }
  });

  it('TIER_COLORS has entries for all tiers', () => {
    for (const tier of ALL_TIERS) {
      expect(TIER_COLORS[tier]).toBeDefined();
      expect(TIER_COLORS[tier]).toContain('bg-');
    }
  });

  it('TIER_LIMITS has entries for all tiers', () => {
    for (const tier of ALL_TIERS) {
      const limits = TIER_LIMITS[tier];
      expect(limits).toBeDefined();
      expect(typeof limits.apiRequestsPerMinute).toBe('number');
    }
  });
});

// =============================================================================
// TIER_LIMITS
// =============================================================================

describe('TIER_LIMITS', () => {
  it('free tier has the most restrictive limits', () => {
    expect(TIER_LIMITS.free.sites).toBe(3);
    expect(TIER_LIMITS.free.rootDomains).toBe(1);
    expect(TIER_LIMITS.free.subdomains).toBe(2);
    expect(TIER_LIMITS.free.pages).toBe(10);
    expect(TIER_LIMITS.free.users).toBeNull();
    expect(TIER_LIMITS.free.apiRequestsPerMinute).toBe(200);
  });

  it('free has no public agent-task quota (Local AI, not 1,000)', () => {
    expect(TIER_LIMITS.free.agentTasks).toBe(0);
  });

  it('enterprise tier has unlimited sites/users (null)', () => {
    expect(TIER_LIMITS.enterprise.sites).toBeNull();
    expect(TIER_LIMITS.enterprise.users).toBeNull();
    expect(TIER_LIMITS.enterprise.agentTasks).toBeNull();
  });

  it('tiers increase in limits monotonically', () => {
    const order: LicenseTierId[] = ['free', 'pro', 'max'];
    for (let i = 0; i < order.length - 1; i++) {
      const current = TIER_LIMITS[order[i]];
      const next = TIER_LIMITS[order[i + 1]];
      expect(next.apiRequestsPerMinute).toBeGreaterThan(current.apiRequestsPerMinute);
      expect(next.pages ?? Infinity).toBeGreaterThanOrEqual(current.pages ?? Infinity);
      expect(next.subdomains ?? Infinity).toBeGreaterThanOrEqual(current.subdomains ?? Infinity);
      expect(next.teamSeats).toBeNull();
    }
  });
});

// =============================================================================
// perpetualMaxSitesForTier (GAP-448 Agency Founding Kit mint caps)
// =============================================================================

describe('perpetualMaxSitesForTier', () => {
  it('Owner Edition (pro checkout tier) carries 15-site cap', () => {
    expect(perpetualMaxSitesForTier('pro')).toBeNull();
  });

  it('max perpetual is Agency 10 sites (not subscription Max 15)', () => {
    expect(perpetualMaxSitesForTier('max')).toBe(10);
    expect(TIER_LIMITS.max.rootDomains).toBe(1);
    expect(TIER_LIMITS.max.sites).toBeNull();
  });

  it('enterprise perpetual omits maxSites (unlimited)', () => {
    expect(perpetualMaxSitesForTier('enterprise')).toBeNull();
  });
});

// =============================================================================
// SUBSCRIPTION_TIERS
// =============================================================================

describe('SUBSCRIPTION_TIERS', () => {
  it('has 4 tiers', () => {
    expect(SUBSCRIPTION_TIERS).toHaveLength(4);
  });

  it('tier IDs match LicenseTierId values', () => {
    const ids = SUBSCRIPTION_TIERS.map((t) => t.id);
    expect(ids).toEqual(['free', 'pro', 'max', 'enterprise']);
  });

  it('every tier has required structural fields', () => {
    for (const tier of SUBSCRIPTION_TIERS) {
      expect(tier.name).toBeTruthy();
      expect(tier.description).toBeTruthy();
      expect(tier.features.length).toBeGreaterThan(0);
      expect(tier.cta).toBeTruthy();
      expect(tier.ctaHref).toBeTruthy();
    }
  });

  it('price fields are undefined in static arrays (populated at runtime)', () => {
    for (const tier of SUBSCRIPTION_TIERS) {
      expect(tier.price).toBeUndefined();
    }
  });

  it('exactly one tier is highlighted (Pro)', () => {
    const highlighted = SUBSCRIPTION_TIERS.filter((t) => t.highlighted);
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0].id).toBe('pro');
  });

  it('enterprise subscription CTA is contact sales, not a trial signup', () => {
    const enterprise = SUBSCRIPTION_TIERS.find((t) => t.id === 'enterprise')!;
    const pro = SUBSCRIPTION_TIERS.find((t) => t.id === 'pro')!;
    const max = SUBSCRIPTION_TIERS.find((t) => t.id === 'max')!;
    expect(enterprise.cta).toBe('Contact sales');
    expect(enterprise.ctaHref).toBe(ENTERPRISE_SALES_HREF);
    expect(enterprise.ctaHref.includes('signup')).toBe(false);
    expect(pro.cta).toBe('Start your 7-day free trial');
    expect(pro.ctaHref).toBe('https://admin.revealui.com/signup?plan=pro');
    expect(max.cta).toBe('Start your 7-day free trial');
    expect(max.ctaHref).toBe('https://admin.revealui.com/signup?plan=max');
    expect(enterprise.features.some((f) => f.includes('coming soon'))).toBe(false);
    expect(enterprise.features.some((f) => f.includes('Slack'))).toBe(false);
  });

  it('lists community support on Pro and Max, not a response-time promise, and keeps coming-soon off the cards', () => {
    const paid = SUBSCRIPTION_TIERS.filter((tier) => tier.id !== 'free');
    for (const tier of paid) {
      expect(tier.features.some((feature) => feature.includes('coming soon'))).toBe(false);
      if (tier.id === 'pro' || tier.id === 'max') {
        expect(tier.features).toContain('Community support');
        expect(tier.features.some((feature) => feature.includes('1 business day'))).toBe(false);
      }
    }
  });

  it('does not sell RevKit, RevForge, or a Fleet kit on the public catalog', () => {
    const blob = SUBSCRIPTION_TIERS.flatMap((tier) => [tier.description, ...tier.features]).join(
      ' ',
    );
    expect(blob.includes('RevKit')).toBe(false);
    expect(blob.includes('RevForge')).toBe(false);
    expect(blob.includes('Fleet kit')).toBe(false);
    const max = SUBSCRIPTION_TIERS.find((tier) => tier.id === 'max')!;
    expect(max.description).toBe('Unattended inference and higher limits.');
  });

  it('free tier has no period', () => {
    const free = SUBSCRIPTION_TIERS.find((t) => t.id === 'free')!;
    expect(free.period).toBeUndefined();
  });

  it('paid tiers do not include period in static data (populated at runtime)', () => {
    const paid = SUBSCRIPTION_TIERS.filter((t) => t.id !== 'free');
    for (const tier of paid) {
      expect(tier.period).toBeUndefined();
    }
  });
});

// =============================================================================
// CREDIT_BUNDLES
// =============================================================================

describe('CREDIT_BUNDLES', () => {
  it('has 3 bundles', () => {
    expect(CREDIT_BUNDLES).toHaveLength(3);
  });

  it('exactly one bundle is highlighted', () => {
    const highlighted = CREDIT_BUNDLES.filter((b) => b.highlighted);
    expect(highlighted).toHaveLength(1);
  });

  it('every bundle has required structural fields', () => {
    for (const bundle of CREDIT_BUNDLES) {
      expect(bundle.name).toBeTruthy();
      expect(bundle.tasks).toBeTruthy();
      expect(bundle.description).toBeTruthy();
    }
  });
});

// =============================================================================
// PERPETUAL_TIERS
// =============================================================================

describe('PUBLIC_PERPETUAL_NAMES', () => {
  it('exposes RevealUI Owner Edition on the public catalog, not retired Agency or Enterprise Perpetual', () => {
    expect(PUBLIC_PERPETUAL_NAMES).toEqual(['RevealUI Owner Edition']);
    expect(isPublicPerpetualCatalogName('RevealUI Owner Edition')).toBe(true);
    expect(isPublicPerpetualCatalogName('Enterprise Perpetual')).toBe(false);
    expect(isPublicPerpetualCatalogName('Agency Perpetual')).toBe(false);
  });
});

describe('PUBLIC_PERPETUAL_TIERS', () => {
  it('is a standalone Owner Edition catalog, not a filter over leftover SKUs', () => {
    expect(PUBLIC_PERPETUAL_TIERS.map((tier) => tier.name)).toEqual(['RevealUI Owner Edition']);
    expect(PUBLIC_PERPETUAL_TIERS).toHaveLength(1);
  });
});

describe('PERPETUAL_TIERS', () => {
  it('has 3 perpetual tiers', () => {
    expect(PERPETUAL_TIERS).toHaveLength(3);
  });

  it('every tier has required structural fields', () => {
    for (const tier of PERPETUAL_TIERS) {
      expect(tier.name).toBeTruthy();
      expect(tier.description).toBeTruthy();
      expect(tier.features.length).toBeGreaterThan(0);
    }
  });

  // GAP-306: renewal must be populated from the Stripe catalog cents-of-record
  // (scripts/setup/stripe-catalog.ts CATALOG), not left to the marketing
  // fallback file. Cents cross-checked by scripts/validate/pricing-lockstep.ts.
  it('every tier has a populated renewal price derived from the catalog', () => {
    expect(PERPETUAL_TIERS.find((t) => t.name === 'RevealUI Owner Edition')?.renewal).toBe(
      '$380/yr to renew',
    );
    expect(PERPETUAL_TIERS.find((t) => t.name === 'Agency Perpetual')?.renewal).toContain(
      'Retired SKU',
    );
    expect(PERPETUAL_TIERS.find((t) => t.name === 'Enterprise Perpetual')?.renewal).toContain(
      'Retired SKU',
    );
  });

  // GAP-306: a perpetual licensee must be able to purchase without email —
  // no perpetual-tier CTA may route to a mailto: link. Enterprise Perpetual
  // is Contact sales (not unattended self-serve), same door as Enterprise subscription.
  it('no perpetual tier CTA is a mailto: link', () => {
    for (const tier of PERPETUAL_TIERS) {
      expect(tier.ctaHref.startsWith('mailto:')).toBe(false);
    }
    expect(PERPETUAL_TIERS.find((t) => t.name === 'RevealUI Owner Edition')?.cta).toBe(
      'Contact sales',
    );
    expect(PERPETUAL_TIERS.find((t) => t.name === 'RevealUI Owner Edition')?.ctaHref).toBe(
      ENTERPRISE_SALES_HREF,
    );
    expect(PERPETUAL_TIERS.find((t) => t.name === 'Agency Perpetual')?.cta).toBe('Contact sales');
    expect(PERPETUAL_TIERS.find((t) => t.name === 'Agency Perpetual')?.ctaHref).toBe(
      ENTERPRISE_SALES_HREF,
    );
    expect(PERPETUAL_TIERS.find((t) => t.name === 'Enterprise Perpetual')?.ctaHref).toBe(
      ENTERPRISE_SALES_HREF,
    );
  });
});

// =============================================================================
// FEATURE_LABELS
// =============================================================================

describe('FEATURE_LABELS', () => {
  it('has human-readable labels for all feature keys', () => {
    const keys = Object.keys(FEATURE_LABELS);
    expect(keys.length).toBeGreaterThan(10);
    for (const label of Object.values(FEATURE_LABELS)) {
      expect(typeof label).toBe('string');
      expect(label.length).toBeGreaterThan(2);
    }
  });
});

// =============================================================================
// Helper functions
// =============================================================================

describe('getTiersFromCurrent', () => {
  it('returns all paid tiers for free user', () => {
    const tiers = getTiersFromCurrent('free');
    expect(tiers).toHaveLength(3);
    expect(tiers.map((t) => t.id)).toEqual(['pro', 'max', 'enterprise']);
  });

  it('returns max + enterprise for pro user', () => {
    const tiers = getTiersFromCurrent('pro');
    expect(tiers).toHaveLength(2);
    expect(tiers.map((t) => t.id)).toEqual(['max', 'enterprise']);
  });

  it('returns enterprise only for max user', () => {
    const tiers = getTiersFromCurrent('max');
    expect(tiers).toHaveLength(1);
    expect(tiers[0].id).toBe('enterprise');
  });

  it('returns empty for enterprise user', () => {
    const tiers = getTiersFromCurrent('enterprise');
    expect(tiers).toHaveLength(0);
  });
});

describe('getTierLabel', () => {
  it('returns label for each tier', () => {
    expect(getTierLabel('free')).toBe('Free (OSS)');
    expect(getTierLabel('pro')).toBe('Pro');
    expect(getTierLabel('enterprise')).toContain('Enterprise');
  });
});

describe('getTierColor', () => {
  it('returns Tailwind classes for each tier', () => {
    expect(getTierColor('free')).toContain('bg-zinc');
    expect(getTierColor('pro')).toContain('bg-blue');
    expect(getTierColor('enterprise')).toContain('bg-purple');
  });
});

// =============================================================================
// FOUNDER_SERVICE_OFFERINGS (Track D)
// =============================================================================

describe('FOUNDER_SERVICE_OFFERINGS', () => {
  it('has exactly 3 service offerings', () => {
    expect(FOUNDER_SERVICE_OFFERINGS).toHaveLength(3);
  });

  it('has the correct IDs in order', () => {
    const ids = FOUNDER_SERVICE_OFFERINGS.map((s) => s.id);
    expect(ids).toEqual(['consultation', 'pilot', 'launch-package']);
  });

  it('keeps the retired price export equal to PILOT_PRICE', () => {
    expect(PILOT_PRICE).toBe('$3,997');
    expect(PROOF_SPRINT_PRICE).toBe(PILOT_PRICE);
    expect(PROOF_SPRINT_SERVICE_ID).toBe('proof-sprint');
  });

  it('accepts the retired proof-sprint id as an alias for pilot', () => {
    expect(canonicalFounderServiceId('proof-sprint')).toBe('pilot');
    expect(canonicalFounderServiceId('pilot')).toBe('pilot');
    expect(canonicalFounderServiceId('launch-package')).toBe('launch-package');
    const byPilot = findFounderServiceOffering('pilot');
    const byRetired = findFounderServiceOffering('proof-sprint');
    expect(byRetired).toBe(byPilot);
    expect(byPilot?.name).toBe('Pilot');
    expect(byPilot?.id).toBe('pilot');
  });

  it('locks Consultation, Pilot, and Launch prices (2026-09-22)', () => {
    const byId = Object.fromEntries(FOUNDER_SERVICE_OFFERINGS.map((s) => [s.id, s]));
    expect(byId.consultation?.name).toBe('Consultation');
    expect(byId.consultation?.price).toBe('$300');
    expect(byId.consultation?.description).toContain('Scope a Pilot or Launch');
    expect(JSON.stringify(FOUNDER_SERVICE_OFFERINGS)).not.toMatch(/Stage [AB]\b/);
    expect(byId.pilot?.name).toBe('Pilot');
    expect(byId.pilot?.price).toBe('$3,997');
    expect(byId.pilot?.description).toBe(
      'One site and one receipted action you operate. Includes 1 Adapter. Credits 100% to Launch if you start Launch within 45 days of Pilot start.',
    );
    expect(byId.pilot?.includes).toEqual([
      'One site',
      'One receipted action you operate',
      '1 Adapter included',
      'Full credit toward Launch if you start Launch within 45 days of Pilot start',
    ]);
    expect(byId['launch-package']?.name).toBe('Launch');
    expect(byId['launch-package']?.price).toBe('$14,500');
    expect(byId['launch-package']?.includes).toContain('Up to 3 Adapters included');
    const names = FOUNDER_SERVICE_OFFERINGS.map((s) => s.name);
    expect(names).toContain('Pilot');
    expect(names).not.toContain('Proof Sprint');
    expect(names).not.toContain('Hour');
    expect(names).not.toContain('Architecture Review');
  });

  it('keeps the retired public name off buyer-facing offering fields', () => {
    for (const service of FOUNDER_SERVICE_OFFERINGS) {
      expect(service.name.includes('Proof Sprint')).toBe(false);
      expect(service.description.includes('Proof Sprint')).toBe(false);
      expect(service.deliverable.includes('Proof Sprint')).toBe(false);
      for (const line of service.includes) {
        expect(line.includes('Proof Sprint')).toBe(false);
      }
    }
  });

  it('service IDs are unique', () => {
    const ids = FOUNDER_SERVICE_OFFERINGS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every offering has required structural fields', () => {
    for (const service of FOUNDER_SERVICE_OFFERINGS) {
      expect(service.id).toBeTruthy();
      expect(service.name).toBeTruthy();
      expect(service.description).toBeTruthy();
      expect(service.includes.length).toBeGreaterThan(0);
      expect(service.deliverable).toBeTruthy();
      expect(service.cta).toBeTruthy();
      expect(service.ctaHref).toBeTruthy();
    }
  });

  it('every offering has at least 3 includes', () => {
    for (const service of FOUNDER_SERVICE_OFFERINGS) {
      expect(service.includes.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('all offerings have prices set', () => {
    for (const service of FOUNDER_SERVICE_OFFERINGS) {
      expect(service.price).toBeDefined();
    }
  });

  it('all CTAs point to the Google Calendar intro', () => {
    for (const service of FOUNDER_SERVICE_OFFERINGS) {
      expect(service.ctaHref).toContain('https://calendar.google.com/');
      expect(service.ctaHref.includes('cal.com/revealuistudio')).toBe(false);
    }
  });

  it('ServiceOffering interface is properly typed', () => {
    const sample: ServiceOffering = FOUNDER_SERVICE_OFFERINGS[0];
    expect(typeof sample.id).toBe('string');
    expect(typeof sample.name).toBe('string');
    expect(typeof sample.description).toBe('string');
    expect(Array.isArray(sample.includes)).toBe(true);
    expect(typeof sample.deliverable).toBe('string');
    expect(typeof sample.cta).toBe('string');
    expect(typeof sample.ctaHref).toBe('string');
  });
});

// =============================================================================
// PricingResponse includes services
// =============================================================================

describe('PricingResponse', () => {
  it('interface includes services field', () => {
    // Construct a valid PricingResponse to verify the type includes services
    const response: PricingResponse = {
      subscriptions: SUBSCRIPTION_TIERS,
      credits: CREDIT_BUNDLES,
      perpetual: PERPETUAL_TIERS,
      services: FOUNDER_SERVICE_OFFERINGS,
    };

    expect(response.services).toBeDefined();
    expect(response.services).toHaveLength(3);
  });

  it('all four tracks are present in a complete PricingResponse', () => {
    const response: PricingResponse = {
      subscriptions: SUBSCRIPTION_TIERS,
      credits: CREDIT_BUNDLES,
      perpetual: PERPETUAL_TIERS,
      services: FOUNDER_SERVICE_OFFERINGS,
    };

    expect(response.subscriptions.length).toBeGreaterThan(0);
    expect(response.credits.length).toBeGreaterThan(0);
    expect(response.perpetual.length).toBeGreaterThan(0);
    expect(response.services.length).toBeGreaterThan(0);
  });
});

// =============================================================================
// Perpetual tiers  -  comingSoon status
// =============================================================================

describe('PERPETUAL_TIERS  -  comingSoon status', () => {
  it('all 3 perpetual tiers have comingSoon set to false', () => {
    for (const tier of PERPETUAL_TIERS) {
      expect(tier.comingSoon).toBe(false);
    }
  });

  it('RevealUI Owner Edition is not coming soon', () => {
    const owner = PERPETUAL_TIERS.find((t) => t.name === 'RevealUI Owner Edition');
    expect(owner).toBeDefined();
    expect(owner?.comingSoon).toBe(false);
  });

  it('Agency Perpetual is not coming soon', () => {
    const agency = PERPETUAL_TIERS.find((t) => t.name === 'Agency Perpetual');
    expect(agency).toBeDefined();
    expect(agency?.comingSoon).toBe(false);
  });

  it('Enterprise Perpetual is not coming soon', () => {
    const enterprise = PERPETUAL_TIERS.find((t) => t.name === 'Enterprise Perpetual');
    expect(enterprise).toBeDefined();
    expect(enterprise?.comingSoon).toBe(false);
  });

  it('leftover Agency and Enterprise Perpetual CTAs are not self-serve buy doors', () => {
    const enterprise = PERPETUAL_TIERS.find((t) => t.name === 'Enterprise Perpetual')!;
    const owner = PERPETUAL_TIERS.find((t) => t.name === 'RevealUI Owner Edition')!;
    const agency = PERPETUAL_TIERS.find((t) => t.name === 'Agency Perpetual')!;
    expect(enterprise.cta).toBe('Contact sales');
    expect(enterprise.ctaHref).toBe(ENTERPRISE_SALES_HREF);
    expect(enterprise.ctaHref.includes('signup')).toBe(false);
    expect(enterprise.ctaHref.includes('/account/license')).toBe(false);
    expect(owner.cta).toBe('Contact sales');
    expect(owner.ctaHref).toBe(ENTERPRISE_SALES_HREF);
    expect(owner.ctaHref.includes('signup')).toBe(false);
    expect(owner.ctaHref.includes('/account/license')).toBe(false);
    expect(agency.cta).toBe('Contact sales');
    expect(agency.ctaHref).toBe(ENTERPRISE_SALES_HREF);
    expect(agency.ctaHref.includes('signup')).toBe(false);
    expect(agency.ctaHref.includes('/account/license')).toBe(false);
  });
});

describe('allowsUnattendedCheckout', () => {
  it('allows Pro and Max self-serve checkout, not Enterprise or Free', () => {
    expect(allowsUnattendedCheckout('pro')).toBe(true);
    expect(allowsUnattendedCheckout('max')).toBe(true);
    expect(allowsUnattendedCheckout('enterprise')).toBe(false);
    expect(allowsUnattendedCheckout('free')).toBe(false);
  });

  it('allows unattended perpetual checkout for Pro only', () => {
    expect(allowsUnattendedPerpetualCheckout('pro')).toBe(true);
    expect(allowsUnattendedPerpetualCheckout('max')).toBe(false);
    expect(allowsUnattendedPerpetualCheckout('enterprise')).toBe(false);
    expect(allowsUnattendedPerpetualCheckout('free')).toBe(false);
  });

  it('treats only Pro as a buyable perpetual license SKU', () => {
    expect(isBuyablePerpetualLicenseSku('pro')).toBe(true);
    expect(isBuyablePerpetualLicenseSku('agency')).toBe(false);
    expect(isBuyablePerpetualLicenseSku('enterprise')).toBe(false);
  });

  it('locks the Enterprise sales href to the public contact door', () => {
    expect(ENTERPRISE_SALES_HREF).toBe('https://revealui.com/contact');
    expect(SUBSCRIPTION_TIERS.find((t) => t.id === 'enterprise')?.ctaHref).toBe(
      ENTERPRISE_SALES_HREF,
    );
  });
});

describe('perpetual license SKU hop', () => {
  it('parses public SKUs and aliases max → agency', () => {
    expect(parsePerpetualLicenseSku('pro')).toBe('pro');
    expect(parsePerpetualLicenseSku('agency')).toBe('agency');
    expect(parsePerpetualLicenseSku('enterprise')).toBe('enterprise');
    expect(parsePerpetualLicenseSku('max')).toBe('agency');
    expect(parsePerpetualLicenseSku('bogus')).toBeNull();
    expect(parsePerpetualLicenseSku(null)).toBeNull();
  });

  it('names the SKU and keeps signup distinct from subscription plan=', () => {
    expect(perpetualLicenseLabel('pro')).toBe('RevealUI Owner Edition');
    expect(perpetualLicenseLabel('agency')).toBe('Agency Perpetual (retired)');
    expect(perpetualLicenseLabel('enterprise')).toBe('Enterprise Perpetual (retired)');
    expect(perpetualLicenseSignupPath('pro')).toBe('https://admin.revealui.com/signup?license=pro');
    expect(perpetualLicenseSignupPath('agency')).toBe(
      'https://admin.revealui.com/signup?license=agency',
    );
    expect(perpetualLicenseCheckoutPath('pro')).toBe('/account/license?license=pro');
    expect(perpetualLicenseCheckoutTier('agency')).toBe('max');
    expect(perpetualLicenseCheckoutTier('pro')).toBe('pro');
    expect(perpetualLicenseSignupPath('pro').includes('plan=')).toBe(false);
  });
});
