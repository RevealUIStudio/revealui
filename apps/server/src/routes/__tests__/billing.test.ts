/**
 * Billing Route Tests
 *
 * Covers: POST /checkout, POST /portal, GET /subscription
 * across auth, Stripe customer creation, and DB lookup scenarios.
 */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks  -  declared before imports so vi.mock hoisting takes effect ─────────

const mockCustomersCreate = vi.hoisted(() => vi.fn());
const mockCustomersRetrieve = vi.hoisted(() => vi.fn());
const mockCheckoutSessionsCreate = vi.hoisted(() => vi.fn());
const mockBillingPortalSessionsCreate = vi.hoisted(() => vi.fn());
const mockSubscriptionsList = vi.hoisted(() => vi.fn());
const mockSubscriptionsCreate = vi.hoisted(() => vi.fn());
const mockSubscriptionsUpdate = vi.hoisted(() => vi.fn());
const mockMeterEventsCreate = vi.hoisted(() => vi.fn());
const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(
    class {
      customers = { create: mockCustomersCreate };
      checkout = { sessions: { create: mockCheckoutSessionsCreate } };
      billingPortal = { sessions: { create: mockBillingPortalSessionsCreate } };
      subscriptions = { list: mockSubscriptionsList, update: mockSubscriptionsUpdate };
      billing = { meterEvents: { create: mockMeterEventsCreate } };
      refunds = { create: vi.fn() };
      invoices = { list: vi.fn() };
    } as unknown as (...args: unknown[]) => unknown,
  ),
}));

vi.mock('@revealui/services', () => ({
  protectedStripe: {
    customers: { create: mockCustomersCreate, retrieve: mockCustomersRetrieve },
    checkout: { sessions: { create: mockCheckoutSessionsCreate } },
    billingPortal: { sessions: { create: mockBillingPortalSessionsCreate } },
    subscriptions: {
      list: mockSubscriptionsList,
      update: mockSubscriptionsUpdate,
      create: mockSubscriptionsCreate,
    },
    refunds: { create: vi.fn() },
    invoices: { list: vi.fn() },
    // GAP-131: billing.meterEvents.create is now wrapped in protectedStripe
    billing: { meterEvents: { create: mockMeterEventsCreate } },
  },
  getStripe: vi.fn(() => ({
    billing: { meterEvents: { create: mockMeterEventsCreate } },
  })),
}));

vi.mock('@revealui/db/schema', () => ({
  accountMemberships: {
    accountId: 'accountMemberships.accountId',
    userId: 'accountMemberships.userId',
    status: 'accountMemberships.status',
  },
  accountSubscriptions: {
    accountId: 'accountSubscriptions.accountId',
    stripeCustomerId: 'accountSubscriptions.stripeCustomerId',
  },
  accountEntitlements: {
    accountId: 'accountEntitlements.accountId',
    tier: 'accountEntitlements.tier',
    status: 'accountEntitlements.status',
  },
  billingCatalog: {
    stripePriceId: 'billingCatalog.stripePriceId',
    planId: 'billingCatalog.planId',
    tier: 'billingCatalog.tier',
    billingModel: 'billingCatalog.billingModel',
    mode: 'billingCatalog.mode',
    active: 'billingCatalog.active',
  },
  users: {
    id: 'users.id',
    stripeCustomerId: 'users.stripeCustomerId',
    updatedAt: 'users.updatedAt',
  },
  licenses: {
    tier: 'licenses.tier',
    status: 'licenses.status',
    expiresAt: 'licenses.expiresAt',
    licenseKey: 'licenses.licenseKey',
    userId: 'licenses.userId',
    createdAt: 'licenses.createdAt',
    deletedAt: 'licenses.deletedAt',
    perpetual: 'licenses.perpetual',
    subscriptionId: 'licenses.subscriptionId',
    supportExpiresAt: 'licenses.supportExpiresAt',
    id: 'licenses.id',
  },
  agentTaskUsage: {
    userId: 'agentTaskUsage.userId',
    overage: 'agentTaskUsage.overage',
    count: 'agentTaskUsage.count',
    cycleStart: 'agentTaskUsage.cycleStart',
  },
}));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((_col: unknown, _val: unknown) => `eq(${String(_col)},${String(_val)})`),
  desc: vi.fn((_col: unknown) => `desc(${String(_col)})`),
  and: vi.fn((...args: unknown[]) => `and(${args.join(',')})`),
  gt: vi.fn((_col: unknown, _val: unknown) => `gt(${String(_col)},${String(_val)})`),
  gte: vi.fn((_col: unknown, _val: unknown) => `gte(${String(_col)},${String(_val)})`),
  lt: vi.fn((_col: unknown, _val: unknown) => `lt(${String(_col)},${String(_val)})`),
  lte: vi.fn((_col: unknown, _val: unknown) => `lte(${String(_col)},${String(_val)})`),
  isNull: vi.fn((_col: unknown) => `isNull(${String(_col)})`),
  ne: vi.fn((_col: unknown, _val: unknown) => `ne(${String(_col)},${String(_val)})`),
  count: vi.fn(() => 'count()'),
  countDistinct: vi.fn((_col: unknown) => `countDistinct(${String(_col)})`),
  sql: Object.assign(
    vi.fn((...args: unknown[]) => `sql(${args.join(',')})`),
    {
      join: vi.fn((...args: unknown[]) => `sql.join(${args.join(',')})`),
    },
  ),
}));

// ─── DB Mock  -  thenable fluent chain ─────────────────────────────────────────
//
// Drizzle's query builder is thenable at any chain depth.
// We need the mock to support both:
//   - `await db.select().from().where()`               (no .limit())
//   - `await db.select().from().where().orderBy().limit(1)`
//
// Making the chain object thenable (via .then()) satisfies both cases.

let _selectResult: unknown[] = [];
let _selectQueue: unknown[][] = [];

const mockDbSelectChain = {
  from: vi.fn(),
  innerJoin: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  // Thenable  -  direct `await` on chain resolves to _selectResult
  then(
    onFulfilled?: (value: unknown[]) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ): Promise<unknown> {
    return Promise.resolve(_selectResult).then(onFulfilled, onRejected);
  },
  catch(onRejected: (reason: unknown) => unknown) {
    return Promise.resolve(_selectResult).catch(onRejected);
  },
};

const mockDbUpdateChain = { set: vi.fn(), where: vi.fn() };

const mockDb = { select: vi.fn(), update: vi.fn(), transaction: vi.fn() };

vi.mock('@revealui/db', () => ({
  getClient: vi.fn(() => mockDb),
  // Null forces ensureStripeCustomer onto the conditional-UPDATE fallback
  // path (same behavior as before #394's advisory-lock addition), which is
  // what these tests were written against.
  getRestPool: vi.fn(() => null),
}));

vi.mock('@revealui/core/observability/logger', () => ({
  logger: mockLogger,
  createLogger: () => mockLogger,
}));

// ─── Import under test (after mocks) ─────────────────────────────────────────

import billingApp, { getEarlyAdopterDiscount } from '../billing.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface UserContext {
  id: string;
  email: string | null;
  name: string;
  role: string;
}

const MOCK_USER: UserContext = {
  id: 'user-123',
  email: 'test@example.com',
  name: 'Test User',
  role: 'admin',
};

/**
 * Wrap billingApp with a user-injecting middleware.
 * Uses a typed Hono so c.set('user', ...) reaches the inner route handlers.
 */
function createApp(
  user: UserContext = MOCK_USER,
  entitlements?: {
    accountId?: string | null;
    subscriptionStatus?: string | null;
    tier?: 'free' | 'pro' | 'max' | 'enterprise';
    limits?: { maxAgentTasks?: number };
  },
) {
  const app = new Hono<{
    Variables: {
      user: UserContext | undefined;
      entitlements?:
        | {
            accountId?: string | null;
            subscriptionStatus?: string | null;
            tier?: 'free' | 'pro' | 'max' | 'enterprise';
            limits?: { maxAgentTasks?: number };
          }
        | undefined;
    };
  }>();
  app.use('*', async (c, next) => {
    c.set('user', user);
    if (entitlements) {
      c.set('entitlements', entitlements);
    }
    await next();
  });
  app.route('/', billingApp);
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: 'Internal server error' }, 500);
  });
  return app;
}

function resetChains() {
  _selectResult = [];
  _selectQueue = [];
  mockDbSelectChain.from.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.innerJoin.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.where.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.orderBy.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.limit.mockImplementation(() => Promise.resolve(_selectResult));
  mockDbUpdateChain.set.mockReturnValue(mockDbUpdateChain);
  mockDbUpdateChain.where.mockResolvedValue({ rowCount: 1 });
  mockDb.select.mockImplementation(() => {
    if (_selectQueue.length > 0) {
      _selectResult = _selectQueue.shift() ?? [];
    }
    return mockDbSelectChain;
  });
  mockDb.update.mockReturnValue(mockDbUpdateChain);
  mockDb.transaction.mockImplementation(async (cb: (tx: typeof mockDb) => Promise<unknown>) =>
    cb(mockDb),
  );
  // Default subscription list  -  empty (no active subscription)
  mockSubscriptionsList.mockResolvedValue({ data: [] });
  mockSubscriptionsUpdate.mockResolvedValue({});
  // Default: a stored customer verifies as a live, non-deleted customer so the
  // reuse fast-path returns it. Tests that exercise re-provisioning override this.
  mockCustomersRetrieve.mockResolvedValue({ id: 'cus_existing', object: 'customer' });
}

function queueSelectResults(...results: unknown[][]) {
  _selectQueue = [...results];
}

function post(path: string, body: unknown) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function get(path: string) {
  return new Request(`http://localhost${path}`, { method: 'GET' });
}

describe('purchase support policy acceptance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    vi.stubEnv('ADMIN_URL', 'https://admin.revealui.com');
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_mock');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, '2026-09-01'])(
    'rejects inline purchase with missing or stale revision %s',
    async (revision) => {
      const res = await createApp().request(
        post('/payment-intent', {
          tier: 'pro',
          acceptedSupportPolicyRevision: revision,
        }),
      );
      expect(res.status).toBe(400);
      expect(mockSubscriptionsCreate).not.toHaveBeenCalled();
      expect(mockCustomersCreate).not.toHaveBeenCalled();
    },
  );

  it.each(['/checkout', '/checkout?ui=embedded'])(
    'discloses the revision before payment in %s',
    async (path) => {
      queueSelectResults(
        [{ stripePriceId: 'price_pro_server' }],
        [{ stripeCustomerId: 'cus_existing' }],
      );
      mockCheckoutSessionsCreate.mockResolvedValue({
        url: 'https://checkout.stripe.com/example',
        client_secret: 'cs_example',
      });
      const res = await createApp().request(post(path, { tier: 'pro' }));
      expect(res.status).toBe(200);
      const session = mockCheckoutSessionsCreate.mock.calls[0]?.[0];
      expect(session.custom_text.submit.message).toContain('By completing this purchase');
      expect(session.custom_text.submit.message).toContain('2026-12-01');
      expect(session.custom_text.submit.message).toContain('no backup support staff');
      expect(session.metadata.support_policy_revision).toBe('2026-12-01');
      expect(session.subscription_data.metadata.support_policy_revision).toBe('2026-12-01');
    },
  );

  it('records explicit inline acceptance on the created subscription', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockSubscriptionsCreate.mockResolvedValue({
      id: 'sub_new',
      status: 'incomplete',
      latest_invoice: {
        payment_intent: { client_secret: 'pi_secret' },
      },
    });
    const res = await createApp().request(
      post('/payment-intent', {
        tier: 'pro',
        acceptedSupportPolicyRevision: '2026-12-01',
      }),
    );
    expect(res.status).toBe(200);
    expect(mockSubscriptionsCreate.mock.calls[0]?.[0].metadata).toEqual(
      expect.objectContaining({
        support_policy_revision: '2026-12-01',
        support_policy_acceptance: 'inline_explicit',
      }),
    );
  });

  it('keeps Stripe creation parameters stable when an accepted inline purchase is retried', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      queueSelectResults(
        [{ stripePriceId: 'price_pro_server' }],
        [{ stripeCustomerId: 'cus_existing' }],
        [{ stripePriceId: 'price_pro_server' }],
        [{ stripeCustomerId: 'cus_existing' }],
      );
      mockSubscriptionsCreate.mockResolvedValue({
        id: 'sub_retry',
        status: 'incomplete',
        latest_invoice: { payment_intent: { client_secret: 'pi_retry' } },
      });
      const app = createApp();
      const body = { tier: 'pro', acceptedSupportPolicyRevision: '2026-12-01' };
      vi.setSystemTime(new Date('2026-10-05T04:00:00Z'));
      expect((await app.request(post('/payment-intent', body))).status).toBe(200);
      vi.setSystemTime(new Date('2026-10-05T04:01:00Z'));
      expect((await app.request(post('/payment-intent', body))).status).toBe(200);
      expect(mockSubscriptionsCreate.mock.calls[1]).toEqual(mockSubscriptionsCreate.mock.calls[0]);
      expect(mockSubscriptionsCreate.mock.calls[0]?.[1].idempotencyKey).toContain('2026-12-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['/checkout-perpetual', '/checkout-support-renewal'])(
    'discloses the policy and records the offered revision for one-time purchase %s',
    async (path) => {
      queueSelectResults(
        path.includes('renewal') ? [{ id: 'license_existing', supportExpiresAt: null }] : [],
        [{ stripePriceId: 'price_one_time' }],
        [{ stripeCustomerId: 'cus_existing' }],
      );
      mockCheckoutSessionsCreate.mockResolvedValue({ url: 'https://checkout.stripe.com/one_time' });
      const res = await createApp().request(post(path, { tier: 'pro' }));
      expect(res.status).toBe(200);
      const session = mockCheckoutSessionsCreate.mock.calls[0]?.[0];
      expect(session.custom_text.submit.message).toContain('2026-12-01');
      expect(session.custom_text.submit.message).toContain(
        'Earlier accepted agreements retain their commitments',
      );
      expect(session.metadata.support_policy_revision).toBe('2026-12-01');
      expect(session.payment_intent_data.metadata.support_policy_revision).toBe('2026-12-01');
    },
  );
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('POST /checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    process.env.STRIPE_SECRET_KEY = 'stripe_test_placeholder';
    process.env.ADMIN_URL = 'https://app.example.com';
    process.env.STRIPE_PRO_PRICE_ID = 'price_pro_server';
    process.env.STRIPE_MAX_PRICE_ID = 'price_max_server';
    process.env.STRIPE_ENTERPRISE_PRICE_ID = 'price_enterprise_server';
  });

  it('returns 401 when not authenticated', async () => {
    // billingApp.request() directly  -  no user ever set in context
    const res = await billingApp.request(post('/checkout', { priceId: 'price_abc' }));
    expect(res.status).toBe(401);
  });

  it('creates Stripe customer when none exists and returns checkout URL', async () => {
    // Queued selects: 1) price lookup, 2) customer check (null → create),
    // 3) re-read after conditional update
    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }],
      [{ stripeCustomerId: null }],
      [{ stripeCustomerId: 'cus_new' }],
    );
    mockCustomersCreate.mockResolvedValue({ id: 'cus_new' });
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_abc',
    });

    const app = createApp();
    const res = await app.request(post('/checkout', { priceId: 'price_pro_server', tier: 'pro' }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.url).toBe('https://checkout.stripe.com/pay/sess_abc');
    expect(new URL(String(body.url)).hostname).toBe('checkout.stripe.com');

    // Should have created a new Stripe customer
    expect(mockCustomersCreate).toHaveBeenCalledOnce();
    expect(mockCustomersCreate).toHaveBeenCalledWith(
      {
        email: MOCK_USER.email,
        metadata: { revealui_user_id: MOCK_USER.id },
      },
      {
        idempotencyKey: `create-customer-${MOCK_USER.id}`,
      },
    );

    // Should have stored the new customer ID on the user record
    expect(mockDb.update).toHaveBeenCalledOnce();

    // Should have created a checkout session with the new customer ID
    expect(mockCheckoutSessionsCreate).toHaveBeenCalledOnce();
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sessionArgs.customer).toBe('cus_new');
    expect(sessionArgs.mode).toBe('subscription');

    // Must include an idempotency key to prevent double-charge on retries
    const sessionOpts = mockCheckoutSessionsCreate.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sessionOpts).toBeDefined();
    expect(sessionOpts.idempotencyKey).toEqual(expect.any(String));
    expect((sessionOpts.idempotencyKey as string).startsWith('checkout-sub-')).toBe(true);
  });

  it('reuses existing Stripe customer when one already exists', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_xyz',
    });

    const app = createApp();
    const res = await app.request(post('/checkout', { priceId: 'price_pro_server' }));

    expect(res.status).toBe(200);
    // Must NOT create a new Stripe customer
    expect(mockCustomersCreate).not.toHaveBeenCalled();
    // Must use the existing customer ID
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sessionArgs.customer).toBe('cus_existing');
  });

  it('interval=year resolves the annual planId and checks out (A4)', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_pro_annual' }], // catalog lookup -> annual price
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_annual',
    });
    const { eq } = await import('drizzle-orm');

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'pro', interval: 'year' }));

    expect(res.status).toBe(200);
    // interval=year maps to the subscription:<tier>:year planId (monthly is unchanged).
    expect(eq).toHaveBeenCalledWith('billingCatalog.planId', 'subscription:pro:year');
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const lineItems = sessionArgs.line_items as Array<{ price: string }>;
    expect(lineItems[0]?.price).toBe('price_pro_annual');
    // Idempotency key carries the interval so a monthly->annual switch can't collide.
    const opts = mockCheckoutSessionsCreate.mock.calls[0]?.[1] as Record<string, unknown>;
    expect((opts.idempotencyKey as string).includes('-year-')).toBe(true);
  });

  it('returns 404 when the annual catalog row is missing', async () => {
    queueSelectResults([]); // catalog lookup -> no annual row resolves
    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'max', interval: 'year' }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('This plan is not available.');
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('returns 404 when the max yearly catalog row is inactive', async () => {
    queueSelectResults([{ stripePriceId: 'price_max_year', active: false }]);
    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'max', interval: 'year' }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('This plan is not available.');
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('interval=year checks out Max on the yearly catalog price', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_year', active: true }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_max_year',
    });
    const { eq } = await import('drizzle-orm');

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'max', interval: 'year' }));

    expect(res.status).toBe(200);
    expect(eq).toHaveBeenCalledWith('billingCatalog.planId', 'subscription:max:year');
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const lineItems = sessionArgs.line_items as Array<{ price: string }>;
    expect(lineItems[0]?.price).toBe('price_max_year');
    const opts = mockCheckoutSessionsCreate.mock.calls[0]?.[1] as Record<string, unknown>;
    expect((opts.idempotencyKey as string).includes('-year-')).toBe(true);
  });

  it('interval=month keeps Max on the monthly catalog price', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_month', active: true }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_max_month',
    });
    const { eq } = await import('drizzle-orm');

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'max', interval: 'month' }));

    expect(res.status).toBe(200);
    expect(eq).toHaveBeenCalledWith('billingCatalog.planId', 'subscription:max');
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const lineItems = sessionArgs.line_items as Array<{ price: string }>;
    expect(lineItems[0]?.price).toBe('price_max_month');
  });

  it('re-provisions when the stored Stripe customer is missing/deleted in the current mode', async () => {
    // Regression: a stored stripe_customer_id from another mode (e.g. a live
    // customer when the deployment runs test keys) or a deleted customer was
    // previously reused unverified, failing checkout with "No such customer"
    // ("Invalid billing request"). It must now be re-provisioned instead.
    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }], // resolveCatalogPriceId
      [{ stripeCustomerId: 'cus_stale' }], // ensureStripeCustomer initial read
      [{ stripeCustomerId: 'cus_new' }], // re-select after fallback create
    );
    // Stored customer no longer exists in this Stripe mode (deleted stub).
    mockCustomersRetrieve.mockResolvedValue({ id: 'cus_stale', object: 'customer', deleted: true });
    mockCustomersCreate.mockResolvedValue({ id: 'cus_new' });
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_new',
    });

    const app = createApp();
    const res = await app.request(post('/checkout', { priceId: 'price_pro_server' }));

    expect(res.status).toBe(200);
    expect(mockCustomersRetrieve).toHaveBeenCalledWith('cus_stale');
    // A fresh customer is created and used — never the stale id.
    expect(mockCustomersCreate).toHaveBeenCalled();
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sessionArgs.customer).toBe('cus_new');
  });

  it('includes tier and user ID in subscription_data metadata', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_max',
    });

    const app = createApp();
    await app.request(post('/checkout', { priceId: 'price_max_server', tier: 'max' }));

    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const meta = (sessionArgs.subscription_data as Record<string, unknown>).metadata as Record<
      string,
      unknown
    >;
    expect(meta.tier).toBe('max');
    expect(meta.revealui_user_id).toBe(MOCK_USER.id);
  });

  it('rejects unattended Enterprise subscription checkout', async () => {
    const app = createApp();
    const res = await app.request(
      post('/checkout', { priceId: 'price_enterprise_server', tier: 'enterprise' }),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('sales');
    expect(body.error as string).toContain('https://revealui.com/contact');
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('defaults to pro tier when tier is not specified', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_pro',
    });

    const app = createApp();
    await app.request(post('/checkout', { priceId: 'price_pro_server' }));

    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const meta = (sessionArgs.subscription_data as Record<string, unknown>).metadata as Record<
      string,
      unknown
    >;
    expect(meta.tier).toBe('pro');
  });

  it('returns 404 for a missing catalog row even when STRIPE_SECRET_KEY is unset', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const app = createApp();
    const res = await app.request(post('/checkout', { priceId: 'price_pro_server' }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('This plan is not available.');
  });

  it('returns 500 when the subscription billing catalog entry is missing', async () => {
    _selectResult = [{ stripeCustomerId: 'cus_existing' }];

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'pro' }));

    expect(res.status).toBe(500);
  });

  it('prefers the drizzle billing catalog price when a matching active entry exists', async () => {
    let selectCallCount = 0;
    mockDb.select.mockImplementation(() => {
      selectCallCount++;
      _selectResult =
        selectCallCount === 1
          ? [{ stripePriceId: 'price_pro_db' }]
          : [{ stripeCustomerId: 'cus_existing' }];
      return mockDbSelectChain;
    });
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_catalog_db',
    });

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'pro' }));

    expect(res.status).toBe(200);
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const lineItems = sessionArgs.line_items as Array<Record<string, unknown>>;
    expect(lineItems[0]?.price).toBe('price_pro_db');
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('rejects checkout when client priceId mismatches the server catalog', async () => {
    queueSelectResults([{ stripePriceId: 'price_pro_server' }]);

    const app = createApp();
    const res = await app.request(post('/checkout', { priceId: 'price_wrong', tier: 'pro' }));

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('server billing catalog');
  });
});

describe('POST /portal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    process.env.STRIPE_SECRET_KEY = 'stripe_test_placeholder';
    process.env.ADMIN_URL = 'https://app.example.com';
  });

  it('returns 401 when not authenticated', async () => {
    const res = await billingApp.request(post('/portal', {}));
    expect(res.status).toBe(401);
  });

  it('returns 400 when user has no Stripe customer', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_enterprise_server' }],
      [],
      [{ stripeCustomerId: null }],
    );

    const app = createApp();
    const res = await app.request(post('/portal', {}));

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('No billing account');
  });

  it('returns portal URL when Stripe customer exists', async () => {
    _selectResult = [{ stripeCustomerId: 'cus_existing' }];
    mockBillingPortalSessionsCreate.mockResolvedValue({
      url: 'https://billing.stripe.com/portal/sess_p',
    });

    const app = createApp();
    const res = await app.request(post('/portal', {}));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.url).toBe('https://billing.stripe.com/portal/sess_p');
    expect(mockBillingPortalSessionsCreate).toHaveBeenCalledWith({
      customer: 'cus_existing',
      return_url: 'https://app.example.com/account/billing',
    });
  });

  it('prefers the hosted account subscription customer for portal access', async () => {
    let selectCallCount = 0;
    mockDb.select.mockImplementation(() => {
      selectCallCount++;
      _selectResult =
        selectCallCount === 1
          ? [{ accountId: 'acct_123' }]
          : selectCallCount === 2
            ? [{ stripeCustomerId: 'cus_account' }]
            : [];
      return mockDbSelectChain;
    });
    mockBillingPortalSessionsCreate.mockResolvedValue({
      url: 'https://billing.stripe.com/portal/sess_account',
    });

    const app = createApp();
    const res = await app.request(post('/portal', {}));

    expect(res.status).toBe(200);
    expect(mockBillingPortalSessionsCreate).toHaveBeenCalledWith({
      customer: 'cus_account',
      return_url: 'https://app.example.com/account/billing',
    });
  });

  it('prefers request-scoped account entitlements for portal access', async () => {
    queueSelectResults([{ stripeCustomerId: 'cus_account_ctx' }]);
    mockBillingPortalSessionsCreate.mockResolvedValue({
      url: 'https://billing.stripe.com/portal/sess_ctx',
    });

    const app = createApp(MOCK_USER, {
      accountId: 'acct_ctx',
      tier: 'pro',
      subscriptionStatus: 'active',
    });
    const res = await app.request(post('/portal', {}));

    expect(res.status).toBe(200);
    expect(mockBillingPortalSessionsCreate).toHaveBeenCalledWith({
      customer: 'cus_account_ctx',
      return_url: 'https://app.example.com/account/billing',
    });
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });
});

describe('GET /subscription', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    process.env.STRIPE_SECRET_KEY = 'stripe_test_placeholder';
  });

  it('returns 401 when not authenticated', async () => {
    const res = await billingApp.request(get('/subscription'));
    expect(res.status).toBe(401);
  });

  it('returns free tier when no license record exists', async () => {
    _selectResult = []; // no license found

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('free');
    expect(body.status).toBe('active');
    expect(body.expiresAt).toBeNull();
    expect(body.licenseKey).toBeNull();
  });

  it('returns active pro license details', async () => {
    _selectResult = [
      { tier: 'pro', status: 'active', expiresAt: null, licenseKey: 'rv-license-key-test-123' },
    ];

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('pro');
    expect(body.status).toBe('active');
    expect(body.licenseKey).toBe('rv-license-key-test-123');
    expect(body.expiresAt).toBeNull();
  });

  it('takes tier/status from request-scoped entitlements but still surfaces the license key (A9)', async () => {
    // The entitlement path short-circuits tier/status resolution, but the license
    // JWT must still be surfaced — a paying hosted customer needs the key to
    // activate a self-hosted framework deploy AND the RevDev daemon (one license,
    // both products). Previously this path returned licenseKey:null.
    _selectResult = [
      { tier: 'pro', status: 'active', expiresAt: null, licenseKey: 'rv-entitlement-key' },
    ];
    const app = createApp(MOCK_USER, {
      accountId: 'acct_123',
      tier: 'max',
      subscriptionStatus: 'past_due',
    });
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('max'); // tier/status still from entitlements
    expect(body.status).toBe('past_due');
    expect(body.expiresAt).toBeNull();
    expect(body.licenseKey).toBe('rv-entitlement-key'); // license key now surfaced
  });

  it('returns revoked license status', async () => {
    _selectResult = [
      { tier: 'pro', status: 'revoked', expiresAt: null, licenseKey: 'rv-license-key-test-456' },
    ];

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('pro');
    expect(body.status).toBe('revoked');
  });

  it('serializes expiresAt as ISO string', async () => {
    const expiresAt = new Date('2027-01-01T00:00:00.000Z');
    _selectResult = [{ tier: 'enterprise', status: 'active', expiresAt, licenseKey: 'rv-ent-key' }];

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.expiresAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it('passes soft-delete filter (isNull deletedAt) to license query', async () => {
    const { isNull } = await import('drizzle-orm');
    _selectResult = [{ tier: 'pro', status: 'active', expiresAt: null, licenseKey: 'rv-key' }];

    const app = createApp();
    await app.request(get('/subscription'));

    // The WHERE clause must include isNull(licenses.deletedAt)
    expect(isNull).toHaveBeenCalledWith('licenses.deletedAt');
  });

  it('reconciles a trialing Stripe subscription when no license row exists', async () => {
    // Sequence of db.select() calls on the no-license path:
    //  1) hosted-snapshot membership (none) 2) license query (none)
    //  3) resolveHostedStripeCustomerId membership (none) 4) users.stripeCustomerId
    queueSelectResults([], [], [], [{ stripeCustomerId: 'cus_trial' }]);
    const trialEnd = 1893456000; // fixed epoch seconds
    mockSubscriptionsList.mockResolvedValue({
      data: [{ status: 'trialing', metadata: { tier: 'pro' }, trial_end: trialEnd }],
    });

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('pro');
    expect(body.status).toBe('trialing');
    expect(body.expiresAt).toBe(new Date(trialEnd * 1000).toISOString());
    expect(body.licenseKey).toBeNull();
    expect(mockSubscriptionsList).toHaveBeenCalledWith({
      customer: 'cus_trial',
      status: 'all',
      limit: 10,
    });
  });

  it('does not call Stripe (stays free) when the user has no Stripe customer', async () => {
    _selectResult = []; // no membership, no license, no stored customer
    mockSubscriptionsList.mockClear();

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('free');
    expect(mockSubscriptionsList).not.toHaveBeenCalled();
  });

  it('surfaces license expiresAt on the entitlements short-circuit for a Max trial', async () => {
    const expiresAt = new Date('2026-08-27T00:00:00.000Z');
    _selectResult = [{ tier: 'max', status: 'active', expiresAt, licenseKey: 'rv-max-trial-key' }];
    const app = createApp(MOCK_USER, {
      accountId: 'acct_max',
      tier: 'max',
      subscriptionStatus: 'trialing',
    });
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('max');
    expect(body.status).toBe('trialing');
    expect(body.expiresAt).toBe('2026-08-27T00:00:00.000Z');
    expect(body.licenseKey).toBe('rv-max-trial-key');
  });

  it('surfaces license expiresAt on the entitlements short-circuit for a Pro trial', async () => {
    const expiresAt = new Date('2026-08-27T00:00:00.000Z');
    _selectResult = [{ tier: 'pro', status: 'active', expiresAt, licenseKey: 'rv-pro-trial-key' }];
    const app = createApp(MOCK_USER, {
      accountId: 'acct_pro',
      tier: 'pro',
      subscriptionStatus: 'trialing',
    });
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('pro');
    expect(body.status).toBe('trialing');
    expect(body.expiresAt).toBe('2026-08-27T00:00:00.000Z');
  });

  it('uses hosted snapshot graceUntil as Max trial expiry when no license row exists', async () => {
    const trialEnd = new Date('2026-08-27T00:00:00.000Z');
    queueSelectResults(
      [{ accountId: 'acct_max_hosted' }],
      [{ tier: 'max', status: 'trialing', graceUntil: trialEnd }],
      [],
    );

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('max');
    expect(body.status).toBe('trialing');
    expect(body.expiresAt).toBe('2026-08-27T00:00:00.000Z');
  });

  it('reconciles a Max Stripe trial when no license row exists', async () => {
    queueSelectResults([], [], [], [{ stripeCustomerId: 'cus_max_trial' }]);
    const trialEnd = 1893456000;
    mockSubscriptionsList.mockResolvedValue({
      data: [{ status: 'trialing', metadata: { tier: 'max' }, trial_end: trialEnd }],
    });

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('max');
    expect(body.status).toBe('trialing');
    expect(body.expiresAt).toBe(new Date(trialEnd * 1000).toISOString());
  });

  it('stays free when a Stripe subscription has no resolvable tier metadata', async () => {
    queueSelectResults([], [], [], [{ stripeCustomerId: 'cus_unlabeled' }]);
    // No tier in metadata  -  never guess a paid tier.
    mockSubscriptionsList.mockResolvedValue({
      data: [{ status: 'trialing', metadata: {}, trial_end: null }],
    });

    const app = createApp();
    const res = await app.request(get('/subscription'));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.tier).toBe('free');
  });
});

describe('POST /upgrade', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    process.env.STRIPE_SECRET_KEY = 'stripe_test_placeholder';
    process.env.STRIPE_PRO_PRICE_ID = 'price_pro_server';
    process.env.STRIPE_MAX_PRICE_ID = 'price_max_server';
    process.env.STRIPE_ENTERPRISE_PRICE_ID = 'price_enterprise_server';
  });

  it('returns 401 when not authenticated', async () => {
    const res = await billingApp.request(
      post('/upgrade', { priceId: 'price_enterprise_server', targetTier: 'enterprise' }),
    );
    expect(res.status).toBe(401);
  });

  it('rejects unattended Enterprise subscription upgrade', async () => {
    const app = createApp();
    const res = await app.request(
      post('/upgrade', { priceId: 'price_enterprise_server', targetTier: 'enterprise' }),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('sales');
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it('returns 400 when user has no Stripe customer', async () => {
    queueSelectResults([{ stripePriceId: 'price_max_server' }], [], [{ stripeCustomerId: null }]);

    const app = createApp();
    const res = await app.request(
      post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('No billing account');
  });

  it('returns 400 when no active subscription exists', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockSubscriptionsList.mockResolvedValue({ data: [] });

    const app = createApp();
    const res = await app.request(
      post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('No active or trialing subscription');
  });

  it('returns 400 when subscription has no items', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [{ id: 'sub_empty', status: 'active', items: { data: [] } }],
    });

    const app = createApp();
    const res = await app.request(
      post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error as string).toContain('no recognized flat-tier item');
  });

  it('returns success with subscriptionId on valid upgrade', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [],
      [{ stripeCustomerId: 'cus_existing' }],
      [{ stripePriceId: 'price_max_server' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [
        {
          id: 'sub_pro',
          status: 'active',
          items: { data: [{ id: 'si_pro', price: { id: 'price_max_server' } }] },
        },
      ],
    });
    mockSubscriptionsUpdate.mockResolvedValue({ id: 'sub_pro' });

    const app = createApp();
    const res = await app.request(
      post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.success).toBe(true);
    expect(body.subscriptionId).toBe('sub_pro');
  });

  it('queries Stripe for the customer active subscription', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [{ id: 'sub_pro', status: 'active', items: { data: [{ id: 'si_pro' }] } }],
    });

    const app = createApp();
    await app.request(post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }));

    expect(mockSubscriptionsList).toHaveBeenCalledWith({
      customer: 'cus_existing',
      status: 'all',
      limit: 10,
    });
  });

  it('prefers the hosted account subscription customer for upgrades', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [{ accountId: 'acct_123' }],
      [{ stripeCustomerId: 'cus_account' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [{ id: 'sub_pro', status: 'active', items: { data: [{ id: 'si_pro' }] } }],
    });

    const app = createApp();
    await app.request(post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }));

    expect(mockSubscriptionsList).toHaveBeenCalledWith({
      customer: 'cus_account',
      status: 'all',
      limit: 10,
    });
  });

  it('prefers request-scoped account entitlements for upgrades', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [{ stripeCustomerId: 'cus_account_ctx' }],
      [{ stripePriceId: 'price_max_server' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [
        {
          id: 'sub_pro',
          status: 'active',
          items: { data: [{ id: 'si_pro', price: { id: 'price_max_server' } }] },
        },
      ],
    });

    const app = createApp(MOCK_USER, {
      accountId: 'acct_ctx',
      tier: 'pro',
      subscriptionStatus: 'active',
    });
    await app.request(post('/upgrade', { targetTier: 'max' }));

    expect(mockSubscriptionsList).toHaveBeenCalledWith({
      customer: 'cus_account_ctx',
      status: 'all',
      limit: 10,
    });
    expect(mockDb.select).toHaveBeenCalledTimes(3);
  });

  it('updates subscription with new price, tier metadata, and prorations', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_server' }],
      [],
      [{ stripeCustomerId: 'cus_existing' }],
      [{ stripePriceId: 'price_max_server' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [
        {
          id: 'sub_pro',
          status: 'active',
          items: { data: [{ id: 'si_pro', price: { id: 'price_max_server' } }] },
        },
      ],
    });

    const app = createApp();
    await app.request(post('/upgrade', { priceId: 'price_max_server', targetTier: 'max' }));

    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      'sub_pro',
      {
        items: [{ id: 'si_pro', price: 'price_max_server' }],
        metadata: {
          tier: 'max',
          revealui_user_id: MOCK_USER.id,
          pending_change: 'upgrade:max',
          pending_change_at: expect.any(String),
        },
        proration_behavior: 'create_prorations',
      },
      { idempotencyKey: `upgrade-sub_pro-max-month-${MOCK_USER.id}` },
    );
  });

  it('rejects upgrade when client priceId mismatches the server catalog', async () => {
    queueSelectResults([{ stripePriceId: 'price_max_server' }]);

    const app = createApp();
    const res = await app.request(post('/upgrade', { priceId: 'price_wrong', targetTier: 'max' }));

    expect(res.status).toBe(400);
  });

  it('interval=year upgrades Max onto the yearly catalog price', async () => {
    queueSelectResults(
      [{ stripePriceId: 'price_max_year', active: true }],
      [],
      [{ stripeCustomerId: 'cus_existing' }],
      [{ stripePriceId: 'price_pro_server' }, { stripePriceId: 'price_max_year' }],
    );
    mockSubscriptionsList.mockResolvedValue({
      data: [
        {
          id: 'sub_pro',
          status: 'active',
          items: { data: [{ id: 'si_pro', price: { id: 'price_pro_server' } }] },
        },
      ],
    });
    const { eq } = await import('drizzle-orm');

    const app = createApp(MOCK_USER, {
      accountId: 'acct_ctx',
      tier: 'pro',
      subscriptionStatus: 'active',
    });
    const res = await app.request(post('/upgrade', { targetTier: 'max', interval: 'year' }));

    expect(res.status).toBe(200);
    expect(eq).toHaveBeenCalledWith('billingCatalog.planId', 'subscription:max:year');
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith(
      'sub_pro',
      expect.objectContaining({
        items: [expect.objectContaining({ id: 'si_pro', price: 'price_max_year' })],
      }),
      { idempotencyKey: `upgrade-sub_pro-max-year-${MOCK_USER.id}` },
    );
  });

  it('returns 404 when the upgrade catalog row is inactive', async () => {
    queueSelectResults([{ stripePriceId: 'price_max_year', active: false }]);
    const app = createApp(MOCK_USER, {
      accountId: 'acct_ctx',
      tier: 'pro',
      subscriptionStatus: 'active',
    });
    const res = await app.request(post('/upgrade', { targetTier: 'max', interval: 'year' }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe('This plan is not available.');
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });
});

describe('POST /report-agent-overage', () => {
  const CRON_SECRET = 'test-cron-secret-abc';

  function cronPost(path: string) {
    return new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': CRON_SECRET,
      },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    process.env.STRIPE_SECRET_KEY = 'stripe_test_placeholder';
    process.env.REVEALUI_CRON_SECRET = CRON_SECRET;
  });

  afterEach(() => {
    delete process.env.STRIPE_AGENT_METER_EVENT_NAME;
  });

  it('returns 401 with invalid cron secret', async () => {
    const res = await billingApp.request(
      new Request('http://localhost/report-agent-overage', {
        method: 'POST',
        headers: { 'X-Cron-Secret': 'wrong-secret' },
      }),
    );
    expect(res.status).toBe(401);
  });

  it('uses default meter event name when STRIPE_AGENT_METER_EVENT_NAME is not set', async () => {
    delete process.env.STRIPE_AGENT_METER_EVENT_NAME;

    const res = await billingApp.request(cronPost('/report-agent-overage'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // No overage rows in mock  -  reported/skipped both 0, but endpoint no longer skips entirely
    expect(body.reported).toBe(0);
    expect(body.skipped).toBe(0);
    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
  });

  it('reports overage via meterEvents.create with correct payload', async () => {
    process.env.STRIPE_AGENT_METER_EVENT_NAME = 'agent_task_overage';
    _selectResult = [{ userId: 'user-1', overage: 42, stripeCustomerId: 'cus_abc' }];
    mockMeterEventsCreate.mockResolvedValue({ identifier: 'evt_1' });

    const res = await billingApp.request(cronPost('/report-agent-overage'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reported).toBe(1);
    expect(body.skipped).toBe(0);

    expect(mockMeterEventsCreate).toHaveBeenCalledOnce();
    expect(mockMeterEventsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        event_name: 'agent_task_overage',
        payload: {
          stripe_customer_id: 'cus_abc',
          value: '42',
        },
        timestamp: expect.any(Number),
      }),
      expect.objectContaining({
        idempotencyKey: expect.stringContaining('overage-user-1-'),
      }),
    );
  });

  it('skips users without stripeCustomerId', async () => {
    process.env.STRIPE_AGENT_METER_EVENT_NAME = 'agent_task_overage';
    _selectResult = [{ userId: 'user-no-stripe', overage: 10, stripeCustomerId: null }];

    const res = await billingApp.request(cronPost('/report-agent-overage'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reported).toBe(0);
    expect(body.skipped).toBe(1);
    expect(mockMeterEventsCreate).not.toHaveBeenCalled();
  });

  it('handles meter event creation failure gracefully', async () => {
    process.env.STRIPE_AGENT_METER_EVENT_NAME = 'agent_task_overage';
    _selectResult = [{ userId: 'user-1', overage: 5, stripeCustomerId: 'cus_fail' }];
    mockMeterEventsCreate.mockRejectedValue(new Error('Stripe error'));

    const res = await billingApp.request(cronPost('/report-agent-overage'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reported).toBe(0);
    expect(body.skipped).toBe(1);
  });
});

// ─── Early Adopter Coupon Tests ─────────────────────────────────────────────

describe('getEarlyAdopterDiscount', () => {
  afterEach(() => {
    delete process.env.REVEALUI_EARLY_ADOPTER_END;
    delete process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO;
    delete process.env.REVEALUI_EARLY_ADOPTER_COUPON_MAX;
    delete process.env.REVEALUI_EARLY_ADOPTER_COUPON_ENT;
  });

  it('returns discounts with coupon when early adopter window is active', () => {
    // Set end date far in the future
    process.env.REVEALUI_EARLY_ADOPTER_END = '2099-12-31T23:59:59Z';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO = 'coupon_pro_40off';

    const result = getEarlyAdopterDiscount('pro');
    expect(result).toEqual({ discounts: [{ coupon: 'coupon_pro_40off' }] });
    // Must NOT have allow_promotion_codes  -  Stripe rejects both together
    expect('allow_promotion_codes' in result).toBe(false);
  });

  it('returns allow_promotion_codes when early adopter window has expired', () => {
    // Set end date in the past
    process.env.REVEALUI_EARLY_ADOPTER_END = '2020-01-01T00:00:00Z';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO = 'coupon_pro_40off';

    const result = getEarlyAdopterDiscount('pro');
    expect(result).toEqual({ allow_promotion_codes: true });
    expect('discounts' in result).toBe(false);
  });

  it('falls back to promotion codes when no coupon is configured for the tier', () => {
    process.env.REVEALUI_EARLY_ADOPTER_END = '2099-12-31T23:59:59Z';
    // No REVEALUI_EARLY_ADOPTER_COUPON_PRO set

    const result = getEarlyAdopterDiscount('pro');
    expect(result).toEqual({ allow_promotion_codes: true });
  });

  it('falls back to promotion codes when no end date is configured', () => {
    // No REVEALUI_EARLY_ADOPTER_END set
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO = 'coupon_pro_40off';

    const result = getEarlyAdopterDiscount('pro');
    expect(result).toEqual({ allow_promotion_codes: true });
  });

  it('applies the correct coupon for each tier', () => {
    process.env.REVEALUI_EARLY_ADOPTER_END = '2099-12-31T23:59:59Z';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO = 'coupon_pro_40off';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_MAX = 'coupon_max_40off';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_ENT = 'coupon_ent_40off';

    expect(getEarlyAdopterDiscount('pro')).toEqual({
      discounts: [{ coupon: 'coupon_pro_40off' }],
    });
    expect(getEarlyAdopterDiscount('max')).toEqual({
      discounts: [{ coupon: 'coupon_max_40off' }],
    });
    expect(getEarlyAdopterDiscount('enterprise')).toEqual({
      discounts: [{ coupon: 'coupon_ent_40off' }],
    });
  });
});

describe('POST /checkout  -  early adopter integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChains();
    process.env.STRIPE_SECRET_KEY = 'stripe_test_placeholder';
    process.env.ADMIN_URL = 'https://app.example.com';
  });

  afterEach(() => {
    delete process.env.REVEALUI_EARLY_ADOPTER_END;
    delete process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO;
    delete process.env.REVEALUI_EARLY_ADOPTER_COUPON_MAX;
    delete process.env.REVEALUI_EARLY_ADOPTER_COUPON_ENT;
  });

  it('passes discounts to Stripe checkout when early adopter coupon is active', async () => {
    process.env.REVEALUI_EARLY_ADOPTER_END = '2099-12-31T23:59:59Z';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO = 'coupon_pro_40off';

    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_ea',
    });

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'pro' }));

    expect(res.status).toBe(200);
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sessionArgs.discounts).toEqual([{ coupon: 'coupon_pro_40off' }]);
    expect(sessionArgs.allow_promotion_codes).toBeUndefined();
  });

  it('passes allow_promotion_codes when early adopter window has expired', async () => {
    process.env.REVEALUI_EARLY_ADOPTER_END = '2020-01-01T00:00:00Z';
    process.env.REVEALUI_EARLY_ADOPTER_COUPON_PRO = 'coupon_pro_40off';

    queueSelectResults(
      [{ stripePriceId: 'price_pro_server' }],
      [{ stripeCustomerId: 'cus_existing' }],
    );
    mockCheckoutSessionsCreate.mockResolvedValue({
      url: 'https://checkout.stripe.com/pay/sess_expired',
    });

    const app = createApp();
    const res = await app.request(post('/checkout', { tier: 'pro' }));

    expect(res.status).toBe(200);
    const sessionArgs = mockCheckoutSessionsCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sessionArgs.allow_promotion_codes).toBe(true);
    expect(sessionArgs.discounts).toBeUndefined();
  });
});
