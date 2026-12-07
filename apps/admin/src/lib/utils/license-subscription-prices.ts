import type { LicenseTierId, PricingResponse, SubscriptionTier } from '@revealui/contracts/pricing';
import type { BillingInterval } from './billing-interval';

/**
 * Display fallbacks for license subscriptions when GET /api/pricing is
 * unreachable. These are the server catalog cents-of-record, not invented
 * UI prices (scripts/setup/stripe-catalog.ts):
 *   Pro 4900 / Max 9900 / Enterprise 149900
 * Lockstep with:
 *   - apps/server/src/routes/pricing.ts HARDCODED_SUBSCRIPTION_PRICES
 *   - apps/marketing/app/lib/pricing-fallbacks.ts SUBSCRIPTION_PRICE_FALLBACKS
 *
 * Never used for agency / services / Fleet SKUs. Checkout never reads these.
 * POST /api/billing/checkout sends `{ tier, interval }` and the handler
 * catalog is the price source of truth.
 */
export const LICENSE_SUBSCRIPTION_PRICE_FALLBACKS: Record<
  LicenseTierId,
  { price: string; period?: string }
> = {
  free: { price: '$0' },
  pro: { price: '$49', period: '/mo' },
  max: { price: '$99', period: '/mo' },
  enterprise: { price: '$1,499', period: '/mo' },
};

/** Annual catalog display. Max is $799/yr — never the retired $299 Max. */
export const LICENSE_SUBSCRIPTION_ANNUAL_PRICE_FALLBACKS: Record<
  LicenseTierId,
  { price: string; period: string }
> = {
  free: { price: '$0', period: '/yr' },
  pro: { price: '$399', period: '/yr' },
  max: { price: '$799', period: '/yr' },
  enterprise: { price: 'Contact sales', period: '/yr' },
};

/**
 * Swap Pro and Max display amounts when the buyer picks yearly.
 * Monthly display is unchanged. Amounts come from the catalog response or
 * the existing annual fallbacks. This does not set the charged price.
 */
export function applyLicenseSubscriptionInterval(
  tiers: SubscriptionTier[],
  interval: BillingInterval,
  catalog?: Pick<PricingResponse, 'subscriptions'> | null,
): SubscriptionTier[] {
  if (interval !== 'year') return tiers;
  return tiers.map((tier) => {
    if (tier.id !== 'pro' && tier.id !== 'max') return tier;
    const fromCatalog = catalog?.subscriptions.find((entry) => entry.id === tier.id);
    const annual = LICENSE_SUBSCRIPTION_ANNUAL_PRICE_FALLBACKS[tier.id];
    return {
      ...tier,
      price: fromCatalog?.annualPrice ?? annual.price,
      period: fromCatalog?.annualPeriod ?? annual.period,
    };
  });
}

export function mergeLicenseSubscriptionPrices(
  tiers: SubscriptionTier[],
  catalog: Pick<PricingResponse, 'subscriptions'> | null | undefined,
): SubscriptionTier[] {
  return tiers.map((tier) => {
    const fromCatalog = catalog?.subscriptions.find((entry) => entry.id === tier.id);
    const fallback = LICENSE_SUBSCRIPTION_PRICE_FALLBACKS[tier.id];
    return {
      ...tier,
      price: fromCatalog?.price ?? fallback.price,
      period: fromCatalog?.period ?? fallback.period,
    };
  });
}
