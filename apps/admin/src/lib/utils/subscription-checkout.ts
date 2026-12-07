/**
 * Self-serve subscription checkout body.
 *
 * POST /api/billing/checkout resolves the price from the server
 * `billing_catalog` (`resolveCatalogPriceId`). A client-baked
 * `NEXT_PUBLIC_STRIPE_*_PRICE_ID` is not that catalog. Posting it is a
 * 400 "Requested price does not match the server billing catalog."
 *
 * Display amounts come from GET /api/pricing (public catalog). Checkout
 * sends the tier and the billing interval the buyer picked. The handler
 * catalog is the price source of truth. Month stays available.
 */

import type { BillingInterval } from './billing-interval';

export type SelfServeSubscriptionTier = 'pro' | 'max';

export interface SubscriptionCheckoutBody {
  tier: SelfServeSubscriptionTier;
  interval: BillingInterval;
}

export function subscriptionCheckoutBody(
  tier: SelfServeSubscriptionTier,
  interval: BillingInterval = 'month',
): SubscriptionCheckoutBody {
  return { tier, interval };
}
