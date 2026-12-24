#!/usr/bin/env tsx
/**
 * Pricing lockstep gate -- cross-checks the Stripe seed CATALOG (cents-of-record)
 * against the public marketing display fallbacks so the two cannot silently
 * drift. Follows `@revealui/contracts/public-catalog`, not leftover admin SKUs
 * in `packages/contracts/src/pricing.ts`.
 *
 * Usage:
 *   tsx scripts/validate/pricing-lockstep.ts          # exit 1 on drift
 *   tsx scripts/validate/pricing-lockstep.ts --warn   # warn-only (exit 0)
 */
import { PUBLIC_PERPETUAL_TIERS } from '@revealui/contracts/public-catalog';
import {
  ANNUAL_SUBSCRIPTION_PRICE_FALLBACKS,
  PERPETUAL_PRICE_FALLBACKS,
  SUBSCRIPTION_PRICE_FALLBACKS,
} from '../../apps/marketing/app/lib/pricing-fallbacks.js';
import { CATALOG } from '../setup/stripe-catalog.js';

const warnOnly = process.argv.includes('--warn');

/** "$1,900" -> 190000 cents. No regex (hardline): strip $ and commas, parse. */
function dollarsToCents(value: string): number {
  const cleaned = value.replaceAll('$', '').replaceAll(',', '').trim();
  return Math.round(Number.parseFloat(cleaned) * 100);
}

function catalogCents(key: string): number | undefined {
  for (const product of CATALOG) {
    for (const price of product.prices) {
      if (price.key === key) return price.unitAmount;
    }
  }
  return undefined;
}

interface Mismatch {
  surface: string;
  tier: string;
  fallback: string;
  fallbackCents: number;
  catalogKey: string;
  catalogCents: number | undefined;
}

const mismatches: Mismatch[] = [];

const SUB_KEY: Record<string, string> = {
  pro: 'revealui_pro_monthly',
  max: 'revealui_max_monthly',
};
for (const [tier, key] of Object.entries(SUB_KEY)) {
  const fb = SUBSCRIPTION_PRICE_FALLBACKS[tier as keyof typeof SUBSCRIPTION_PRICE_FALLBACKS];
  if (!fb?.price.startsWith('$')) continue;
  const fallbackCents = dollarsToCents(fb.price);
  const declared = catalogCents(key);
  if (declared !== fallbackCents) {
    mismatches.push({
      surface: 'subscription',
      tier,
      fallback: fb.price,
      fallbackCents,
      catalogKey: key,
      catalogCents: declared,
    });
  }
}

const ANNUAL_SUB_KEY: Record<string, string> = {
  pro: 'revealui_pro_yearly',
  max: 'revealui_max_yearly',
};
for (const [tier, key] of Object.entries(ANNUAL_SUB_KEY)) {
  const fb =
    ANNUAL_SUBSCRIPTION_PRICE_FALLBACKS[tier as keyof typeof ANNUAL_SUBSCRIPTION_PRICE_FALLBACKS];
  if (!fb?.price || fb.price === '$0' || !fb.price.startsWith('$')) continue;
  const fallbackCents = dollarsToCents(fb.price);
  const declared = catalogCents(key);
  if (declared !== fallbackCents) {
    mismatches.push({
      surface: 'subscription-annual',
      tier,
      fallback: fb.price,
      fallbackCents,
      catalogKey: key,
      catalogCents: declared,
    });
  }
}

const PERP_KEY: Record<string, string> = {
  'RevealUI Owner Edition': 'revealui_pro_perpetual',
};
for (const [name, key] of Object.entries(PERP_KEY)) {
  const fb = PERPETUAL_PRICE_FALLBACKS[name];
  if (!fb) continue;
  const fallbackCents = dollarsToCents(fb.price);
  const declared = catalogCents(key);
  if (declared !== fallbackCents) {
    mismatches.push({
      surface: 'perpetual',
      tier: name,
      fallback: fb.price,
      fallbackCents,
      catalogKey: key,
      catalogCents: declared,
    });
  }
}

// Renewal cents-of-record: PUBLIC_PERPETUAL_TIERS (public catalog) and
// PERPETUAL_PRICE_FALLBACKS (marketing fallback) must match CATALOG's
// revealui_renewal_pro price. Leftover admin SKUs stay in pricing.ts.
const RENEWAL_KEY: Record<string, string> = {
  'RevealUI Owner Edition': 'revealui_renewal_pro',
};

function checkRenewalSurface(surface: string, renewals: Record<string, string | undefined>): void {
  for (const [name, key] of Object.entries(RENEWAL_KEY)) {
    const renewal = renewals[name];
    if (!renewal) continue;
    const fallbackCents = dollarsToCents(renewal);
    const declared = catalogCents(key);
    if (declared !== fallbackCents) {
      mismatches.push({
        surface,
        tier: name,
        fallback: renewal,
        fallbackCents,
        catalogKey: key,
        catalogCents: declared,
      });
    }
  }
}

checkRenewalSurface(
  'perpetual-renewal',
  Object.fromEntries(PUBLIC_PERPETUAL_TIERS.map((tier) => [tier.name, tier.renewal])),
);
checkRenewalSurface(
  'perpetual-renewal-fallback',
  Object.fromEntries(
    Object.entries(PERPETUAL_PRICE_FALLBACKS).map(([name, fb]) => [name, fb.renewal]),
  ),
);

if (mismatches.length === 0) {
  console.log('  OK: seed CATALOG cents match the marketing display fallbacks');
  process.exit(0);
}

console.log(
  `  ${warnOnly ? 'WARN' : 'DRIFT'}: ${mismatches.length} surface(s) disagree with the seed CATALOG:`,
);
for (const m of mismatches) {
  console.log(
    `    [${m.surface}] ${m.tier}: fallback ${m.fallback} (${m.fallbackCents}) != CATALOG ${m.catalogKey} (${m.catalogCents ?? 'MISSING'})`,
  );
}
console.log('  Update the seeder CATALOG + public-catalog / pricing-fallbacks together.');
process.exit(warnOnly ? 0 : 1);
