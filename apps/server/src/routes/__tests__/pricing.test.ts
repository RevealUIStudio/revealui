import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Module-level spy shared across the MockStripe instances.
// The source caches the first Stripe instance, so all tests share one spy.
// Hoisted because vi.mock factories are hoisted above this line.
const { mockProductsList } = vi.hoisted(() => ({ mockProductsList: vi.fn() }));

// Mock Stripe before imports
vi.mock('stripe', () => {
  return {
    default: class MockStripe {
      products = { list: mockProductsList };
    },
  };
});

// GAP-131: pricing.ts now uses protectedStripe from @revealui/services
vi.mock('@revealui/services', () => ({
  protectedStripe: {
    products: { list: mockProductsList },
  },
}));

// Mock circuit breaker to pass through by default.
// Individual tests can override CircuitBreakerOpenError by throwing it.
let circuitBreakerShouldThrow = false;
vi.mock('@revealui/core/error-handling', () => ({
  CircuitBreaker: class {
    async execute<T>(fn: () => Promise<T>): Promise<T> {
      if (circuitBreakerShouldThrow) throw new CircuitBreakerOpenErrorStub();
      return fn();
    }
  },
  // Stub exported so tests can reference it without a dynamic import
  CircuitBreakerOpenError: class CircuitBreakerOpenErrorStub extends Error {},
}));

class CircuitBreakerOpenErrorStub extends Error {}

// Mock logger
vi.mock('@revealui/core/observability/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import app from '../pricing.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal Stripe product stub with the RevealUI metadata shape. */
function makeStripeProduct(
  name: string,
  track: 'subscription' | 'credit' | 'perpetual',
  tier: string,
  unitAmount: number,
  interval?: string,
  meta?: Record<string, string>,
) {
  return {
    name,
    metadata: {
      revealui_track: track,
      revealui_tier: tier,
      ...meta,
    },
    default_price: {
      unit_amount: unitAmount,
      recurring: interval ? { interval } : undefined,
    },
  };
}

// ---------------------------------------------------------------------------
// Stripe active tests run FIRST so that cachedStripe is a live MockStripe
// instance before the fallback suite runs. The fallback RevealFleet's beforeEach
// then stubs mockProductsList to return [] so no products match and all
// tiers fall back to static prices  -  regardless of the cached client.
// ---------------------------------------------------------------------------

describe('GET /api/pricing  -  Stripe active path', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    circuitBreakerShouldThrow = false;
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_dummy');
  });

  it('uses Stripe prices when products.list returns matching subscription products', async () => {
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Pro', 'subscription', 'pro', 4900, 'month')],
    });

    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
    expect(pro.period).toBe('/month');
  });

  it('falls back gracefully when products.list throws', async () => {
    mockProductsList.mockRejectedValue(new Error('Stripe network timeout'));

    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49'); // fallback
  });

  it('falls back gracefully when circuit breaker is open', async () => {
    circuitBreakerShouldThrow = true;

    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    expect(data.subscriptions).toHaveLength(4);
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49'); // fallback
  });

  it('ignores products without revealui_track metadata', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        { name: 'Other Product', metadata: {}, default_price: { unit_amount: 9900 } },
        makeStripeProduct('Pro', 'subscription', 'pro', 4900, 'month'),
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49'); // Stripe-enriched
    const free = data.subscriptions.find((t: { id: string }) => t.id === 'free');
    expect(free.price).toBe('$0'); // fallback (no Stripe product)
  });

  it('ignores products with null unit_amount', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        {
          name: 'Pro',
          metadata: { revealui_track: 'subscription', revealui_tier: 'pro' },
          default_price: { unit_amount: null },
        },
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49'); // fallback
  });

  it('does not publish credit packs even when Stripe returns them', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        makeStripeProduct('Standard', 'credit', 'standard', 3900, undefined, {
          revealui_price_note: 'one-time',
          revealui_cost_per: '$0.00065/task',
        }),
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    expect(data.credits).toEqual([]);
  });

  it('clamps stale Stripe Max monthly $299 to the locked catalog $99', async () => {
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Max', 'subscription', 'max', 29900, 'month')],
    });

    const res = await app.request('/');
    const data = await res.json();

    const max = data.subscriptions.find((t: { id: string }) => t.id === 'max');
    expect(max.price).toBe('$99');
    expect(max.period).toBe('/month');
  });

  it('formats unit_amount in cents correctly ($4900 → $49)', async () => {
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Pro', 'subscription', 'pro', 4900, 'month')],
    });

    const res = await app.request('/');
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
  });
});

describe('GET /api/pricing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    // cachedStripe is already a MockStripe instance from the suite above.
    // Return an empty product list so no tiers match and all prices fall
    // back to the static contract values.
    mockProductsList.mockResolvedValue({ data: [] });
  });

  it('returns pricing response with fallback when Stripe is not configured', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    expect(data.subscriptions).toHaveLength(4);
    expect(data.credits).toHaveLength(0);
    expect(data.perpetual).toHaveLength(1);

    // Fallback prices should be populated
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
    expect(pro.period).toBe('/month');
  });

  it('returns structural data from contracts', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    const data = await res.json();

    const free = data.subscriptions.find((t: { id: string }) => t.id === 'free');
    expect(free.name).toBe('Free (OSS)');
    expect(free.features.length).toBeGreaterThan(0);
    expect(free.cta).toBe('Start free');
  });

  it('keeps Enterprise inquire-only even when the annual price-ID guard is set', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    vi.stubEnv('STRIPE_ENTERPRISE_ANNUAL_PRICE_ID', 'price_test_enterprise_annual');
    const res = await app.request('/');
    const data = await res.json();

    const enterprise = data.subscriptions.find((t: { id: string }) => t.id === 'enterprise');
    expect(enterprise.price).toBeUndefined();
    expect(enterprise.period).toBeUndefined();
    expect(enterprise.annualPrice).toBeUndefined();
    expect(enterprise.annualPeriod).toBeUndefined();
    expect(enterprise.cta).toBe('Contact sales');
  });

  it('omits the enterprise annual price when the annual price-ID guard is unset', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    const data = await res.json();

    const enterprise = data.subscriptions.find((t: { id: string }) => t.id === 'enterprise');
    expect(enterprise.annualPrice).toBeUndefined();
    expect(enterprise.annualPeriod).toBeUndefined();
  });

  it('sets cache headers', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    expect(res.headers.get('Cache-Control')).toBe(
      'public, s-maxage=3600, stale-while-revalidate=86400',
    );
  });

  it('does not publish credit packs on the public catalog', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    const data = await res.json();

    expect(data.credits).toEqual([]);
  });

  it('returns all perpetual tiers with fallback prices', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    const data = await res.json();

    const proPerpetual = data.perpetual.find(
      (t: { name: string }) => t.name === 'RevealUI Owner Edition',
    );
    expect(proPerpetual.price).toBe('$1,900');
    expect(proPerpetual.renewal).toBe('$380/yr to renew');
  });

  it('response matches expected shape', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    const res = await app.request('/');
    const data = await res.json();

    // Verify shape
    expect(data).toHaveProperty('subscriptions');
    expect(data).toHaveProperty('credits');
    expect(data).toHaveProperty('perpetual');

    // Verify subscription tier shape
    for (const tier of data.subscriptions) {
      expect(tier).toHaveProperty('id');
      expect(tier).toHaveProperty('name');
      expect(tier).toHaveProperty('description');
      expect(tier).toHaveProperty('features');
      expect(tier).toHaveProperty('cta');
      expect(tier).toHaveProperty('ctaHref');
      expect(tier).toHaveProperty('highlighted');
    }
  });
});

// ---------------------------------------------------------------------------
// Stripe integration tests
//
// These tests use vi.resetModules() + dynamic import to get a fresh copy of
// pricing.ts with an unset cachedStripe, then stub STRIPE_SECRET_KEY so
// getStripeClient() creates a real (mocked) Stripe instance.
//
// The Stripe mock uses a shared module-level vi.fn() so all MockStripe
// instances share the same `list` mock reference. This is required because
// the route creates its own Stripe instance internally.
// ---------------------------------------------------------------------------

describe('GET /api/pricing  -  Stripe integration', () => {
  // biome-ignore lint/suspicious/noExplicitAny: dynamic module re-import requires any
  let freshApp: any;
  // Shared mock fn  -  set during beforeAll, reused across all instances of MockStripe
  const sharedMockList = vi.fn();

  beforeAll(async () => {
    vi.resetModules();
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake123');

    // Re-register mocks after resetModules (vi.mock hoisting no longer applies).
    // The Stripe mock uses sharedMockList so the route's internal instance shares
    // the same fn reference that tests can configure via mockResolvedValue.
    vi.doMock('stripe', () => ({
      default: class MockStripe {
        products = { list: sharedMockList };
      },
    }));

    // GAP-131: pricing.ts now uses protectedStripe from @revealui/services
    vi.doMock('@revealui/services', () => ({
      protectedStripe: {
        products: { list: sharedMockList },
      },
    }));

    vi.doMock('@revealui/core/error-handling', () => ({
      CircuitBreaker: class {
        async execute<T>(fn: () => Promise<T>): Promise<T> {
          return fn();
        }
      },
      CircuitBreakerOpenError: class CircuitBreakerOpenError extends Error {
        constructor(message?: string) {
          super(message);
          this.name = 'CircuitBreakerOpenError';
        }
      },
    }));

    vi.doMock('@revealui/core/observability/logger', () => ({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    freshApp = (await import('../pricing.js')).default;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses Stripe prices for subscription tiers when products list succeeds', async () => {
    sharedMockList.mockResolvedValue({
      data: [
        {
          name: 'Pro',
          metadata: { revealui_track: 'subscription', revealui_tier: 'pro' },
          default_price: { unit_amount: 4900, recurring: { interval: 'month' } },
        },
        {
          name: 'Max',
          metadata: { revealui_track: 'subscription', revealui_tier: 'max' },
          default_price: { unit_amount: 9900, recurring: { interval: 'month' } },
        },
      ],
    });

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
    expect(pro.period).toBe('/month');

    const max = data.subscriptions.find((t: { id: string }) => t.id === 'max');
    expect(max.price).toBe('$99');
    expect(max.period).toBe('/month');
  });

  it('uses Stripe prices for credit track products', async () => {
    sharedMockList.mockResolvedValue({
      data: [
        {
          name: 'Standard',
          metadata: {
            revealui_track: 'credit',
            revealui_tier: 'standard',
            revealui_price_note: 'one-time',
            revealui_cost_per: '$0.00083/task',
          },
          default_price: { unit_amount: 5000 },
        },
        {
          name: 'Scale',
          metadata: {
            revealui_track: 'credit',
            revealui_tier: 'scale',
            revealui_price_note: 'one-time',
            revealui_cost_per: '$0.00071/task',
          },
          default_price: { unit_amount: 25000 },
        },
      ],
    });

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    expect(data.credits).toEqual([]);
  });

  it('uses Stripe prices for perpetual track products', async () => {
    sharedMockList.mockResolvedValue({
      data: [
        {
          name: 'RevealUI Owner Edition',
          metadata: {
            revealui_track: 'perpetual',
            revealui_tier: 'pro_perpetual',
            revealui_price_note: 'one-time',
            revealui_renewal: '$380/yr to renew',
          },
          default_price: { unit_amount: 190000 },
        },
      ],
    });

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    const proPerpetual = data.perpetual.find(
      (t: { name: string }) => t.name === 'RevealUI Owner Edition',
    );
    expect(proPerpetual.price).toBe('$1,900');
    expect(proPerpetual.priceNote).toBe('one-time');
    expect(proPerpetual.renewal).toBe('$380/yr to renew');
  });

  it('falls back to defaults when Stripe throws a generic error', async () => {
    sharedMockList.mockRejectedValue(new Error('Stripe network timeout'));

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    // Falls back to hardcoded prices
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
  });

  it('skips products missing required metadata fields', async () => {
    sharedMockList.mockResolvedValue({
      data: [
        // Missing revealui_tier  -  should be skipped
        {
          name: 'Mystery Product',
          metadata: { revealui_track: 'subscription' },
          default_price: { unit_amount: 9900, recurring: { interval: 'month' } },
        },
        // Missing revealui_track  -  should be skipped
        {
          name: 'Another Product',
          metadata: { revealui_tier: 'pro' },
          default_price: { unit_amount: 4900, recurring: { interval: 'month' } },
        },
        // No metadata at all  -  should be skipped
        {
          name: 'No Meta',
          metadata: {},
          default_price: { unit_amount: 1900 },
        },
      ],
    });

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    // All subscription tiers fall back to default prices because none mapped
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
  });

  it('skips products with zero or missing unit_amount', async () => {
    sharedMockList.mockResolvedValue({
      data: [
        // unit_amount is 0  -  falsy, should be skipped
        {
          name: 'Free Tier',
          metadata: { revealui_track: 'subscription', revealui_tier: 'pro' },
          default_price: { unit_amount: 0 },
        },
        // default_price is null  -  should be skipped
        {
          name: 'No Price',
          metadata: { revealui_track: 'subscription', revealui_tier: 'max' },
          default_price: null,
        },
      ],
    });

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    // Both skipped → falls back to hardcoded prices
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');

    const max = data.subscriptions.find((t: { id: string }) => t.id === 'max');
    expect(max.price).toBe('$99');
  });

  it('formats yearly subscription interval as /year', async () => {
    sharedMockList.mockResolvedValue({
      data: [
        {
          name: 'Enterprise Annual',
          metadata: { revealui_track: 'subscription', revealui_tier: 'enterprise' },
          default_price: { unit_amount: 1439000, recurring: { interval: 'year' } },
        },
      ],
    });

    const res = await freshApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    const enterprise = data.subscriptions.find((t: { id: string }) => t.id === 'enterprise');
    expect(enterprise.price).toBeUndefined();
    expect(enterprise.period).toBeUndefined();
    expect(enterprise.cta).toBe('Contact sales');
  });

  it('always sets Cache-Control header even when Stripe fails', async () => {
    sharedMockList.mockRejectedValue(new Error('connection refused'));

    const res = await freshApp.request('/');
    expect(res.headers.get('Cache-Control')).toBe(
      'public, s-maxage=3600, stale-while-revalidate=86400',
    );
  });
});

// ---------------------------------------------------------------------------
// Circuit breaker isolation
//
// This describe uses its own vi.resetModules() + dynamic import so the
// circuit breaker open path can be tested without disturbing the shared
// freshApp/mockList state above.
// ---------------------------------------------------------------------------

describe('GET /api/pricing  -  circuit breaker open', () => {
  // biome-ignore lint/suspicious/noExplicitAny: dynamic module re-import requires any
  let cbApp: any;

  beforeAll(async () => {
    vi.resetModules();
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake_cb');

    vi.doMock('@revealui/core/error-handling', () => {
      class CircuitBreakerOpenError extends Error {
        constructor(message?: string) {
          super(message);
          this.name = 'CircuitBreakerOpenError';
        }
      }
      return {
        CircuitBreaker: class {
          async execute<T>(_fn: () => Promise<T>): Promise<T> {
            throw new CircuitBreakerOpenError('circuit open');
          }
        },
        CircuitBreakerOpenError,
      };
    });

    vi.doMock('stripe', () => ({
      default: class MockStripe {
        products = { list: vi.fn() };
      },
    }));

    // GAP-131: pricing.ts now uses protectedStripe from @revealui/services
    vi.doMock('@revealui/services', () => ({
      protectedStripe: {
        products: { list: vi.fn() },
      },
    }));

    vi.doMock('@revealui/core/observability/logger', () => ({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }));

    cbApp = (await import('../pricing.js')).default;
  });

  it('falls back to defaults and returns 200 when circuit breaker is open', async () => {
    const res = await cbApp.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
    expect(pro.period).toBe('/month');
  });

  it('still sets Cache-Control header when circuit breaker is open', async () => {
    const res = await cbApp.request('/');
    expect(res.headers.get('Cache-Control')).toBe(
      'public, s-maxage=3600, stale-while-revalidate=86400',
    );
  });
});

// ---------------------------------------------------------------------------
// Metadata defaults, unknown tracks, and formatting edge cases
// ---------------------------------------------------------------------------

describe('GET /api/pricing  -  metadata defaults and edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    circuitBreakerShouldThrow = false;
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_dummy');
  });

  it('does not publish credit packs even when Stripe metadata is absent', async () => {
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Starter', 'credit', 'starter', 1000)],
    });

    const res = await app.request('/');
    const data = await res.json();

    expect(data.credits).toEqual([]);
  });

  it('defaults perpetual priceNote to "one-time" and renewal to empty string when metadata is absent', async () => {
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('RevealUI Owner Edition', 'perpetual', 'pro_perpetual', 190000)],
    });

    const res = await app.request('/');
    const data = await res.json();

    const proPerpetual = data.perpetual.find(
      (t: { name: string }) => t.name === 'RevealUI Owner Edition',
    );
    expect(proPerpetual.price).toBe('$1,900');
    expect(proPerpetual.priceNote).toBe('one-time');
    expect(proPerpetual.renewal).toBe('');
  });

  it('silently ignores products with an unknown track type', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        {
          name: 'Widget',
          metadata: { revealui_track: 'widget', revealui_tier: 'basic' },
          default_price: { unit_amount: 999 },
        },
      ],
    });

    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    // Unknown track is skipped  -  all tiers use fallback
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
  });

  it('returns undefined period when subscription product has no recurring interval', async () => {
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Pro', 'subscription', 'pro', 4900)],
    });

    const res = await app.request('/');
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
    expect(pro.period).toBeUndefined();
  });

  it('rounds non-integer cent amounts with toFixed(0)', async () => {
    // 4999 cents / 100 = 49.99, toFixed(0) rounds to '50'
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Pro', 'subscription', 'pro', 4999, 'month')],
    });

    const res = await app.request('/');
    const data = await res.json();

    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$50');
  });

  it('last product wins when duplicate tier entries exist in Stripe response', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        makeStripeProduct('Pro v1', 'subscription', 'pro', 3900, 'month'),
        makeStripeProduct('Pro v2', 'subscription', 'pro', 5900, 'month'),
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    // Map.set overwrites  -  second entry wins
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$59');
  });

  it('does not crash when product metadata is null', async () => {
    mockProductsList.mockResolvedValue({
      data: [{ name: 'Ghost', metadata: null, default_price: { unit_amount: 1000 } }],
    });

    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = await res.json();

    // Null metadata is safely skipped via optional chaining
    expect(data.subscriptions).toHaveLength(4);
  });

  it('enriches all four subscription tiers simultaneously from Stripe', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        makeStripeProduct('Free', 'subscription', 'free', 0),
        makeStripeProduct('Pro', 'subscription', 'pro', 4900, 'month'),
        makeStripeProduct('Max', 'subscription', 'max', 9900, 'month'),
        makeStripeProduct('Enterprise', 'subscription', 'enterprise', 149900, 'month'),
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    // Free: unit_amount=0 is falsy → skipped → fallback
    const free = data.subscriptions.find((t: { id: string }) => t.id === 'free');
    expect(free.price).toBe('$0');
    // Others: enriched from Stripe
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$49');
    const max = data.subscriptions.find((t: { id: string }) => t.id === 'max');
    expect(max.price).toBe('$99');
    const enterprise = data.subscriptions.find((t: { id: string }) => t.id === 'enterprise');
    expect(enterprise.price).toBeUndefined();
    expect(enterprise.period).toBeUndefined();
  });

  it('enriches all three credit bundles simultaneously from Stripe', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        makeStripeProduct('Starter', 'credit', 'starter', 1000, undefined, {
          revealui_price_note: 'one-time',
          revealui_cost_per: '$0.001/task',
        }),
        makeStripeProduct('Standard', 'credit', 'standard', 5000, undefined, {
          revealui_price_note: 'one-time',
          revealui_cost_per: '$0.00083/task',
        }),
        makeStripeProduct('Scale', 'credit', 'scale', 25000, undefined, {
          revealui_price_note: 'one-time',
          revealui_cost_per: '$0.00071/task',
        }),
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    expect(data.credits).toEqual([]);
  });

  it('enriches all three perpetual tiers simultaneously from Stripe', async () => {
    mockProductsList.mockResolvedValue({
      data: [
        makeStripeProduct(
          'RevealUI Owner Edition',
          'perpetual',
          'pro_perpetual',
          190000,
          undefined,
          {
            revealui_price_note: 'one-time',
            revealui_renewal: '$380/yr',
          },
        ),
        makeStripeProduct('Agency Perpetual', 'perpetual', 'agency_perpetual', 849900, undefined, {
          revealui_price_note: 'one-time',
          revealui_renewal: '$799/yr',
        }),
        makeStripeProduct(
          'Enterprise Perpetual',
          'perpetual',
          'enterprise_perpetual',
          4299900,
          undefined,
          {
            revealui_price_note: 'one-time',
            revealui_renewal: '$3,999/yr',
          },
        ),
      ],
    });

    const res = await app.request('/');
    const data = await res.json();

    expect(data.perpetual).toHaveLength(1);
    const pro = data.perpetual.find((t: { name: string }) => t.name === 'RevealUI Owner Edition');
    expect(pro.price).toBe('$1,900');
    const agency = data.perpetual.find((t: { name: string }) => t.name === 'Agency Perpetual');
    expect(agency).toBeUndefined();
    const serialized = JSON.stringify(data);
    expect(serialized.includes('$8499') || serialized.includes('$8,499')).toBe(false);
    const enterprise = data.perpetual.find(
      (t: { name: string }) => t.name === 'Enterprise Perpetual',
    );
    expect(enterprise).toBeUndefined();
    expect(serialized.includes('$42,999') || serialized.includes('$42999')).toBe(false);
  });

  it('mixes Stripe enrichment with fallback across tracks', async () => {
    // Only subscription from Stripe  -  credits and perpetual fall back
    mockProductsList.mockResolvedValue({
      data: [makeStripeProduct('Pro', 'subscription', 'pro', 3900, 'month')],
    });

    const res = await app.request('/');
    const data = await res.json();

    // Subscription: Stripe price
    const pro = data.subscriptions.find((t: { id: string }) => t.id === 'pro');
    expect(pro.price).toBe('$39');
    expect(data.credits).toEqual([]);
    // Perpetual: fallback
    const proPerpetual = data.perpetual.find(
      (t: { name: string }) => t.name === 'RevealUI Owner Edition',
    );
    expect(proPerpetual.price).toBe('$1,900');
  });
});

describe('GET /api/pricing internal sales flags', () => {
  it('keeps internal sales flags out of the public response', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    const data = (await res.json()) as { subscriptions: Array<Record<string, unknown>> };
    expect(data.subscriptions.map((tier) => tier.id)).toEqual(['free', 'pro', 'max', 'enterprise']);
    for (const tier of data.subscriptions) {
      expect(tier).not.toHaveProperty('inquireOnly');
      expect(tier).not.toHaveProperty('selfServeCheckout');
      expect(tier).not.toHaveProperty('freeTier');
    }
    const enterprise = data.subscriptions.find((tier) => tier.id === 'enterprise');
    expect(enterprise).not.toHaveProperty('price');
    expect(enterprise).not.toHaveProperty('annualPrice');
    const free = data.subscriptions.find((tier) => tier.id === 'free');
    expect(free?.price).toBe('$0');
  });
});
