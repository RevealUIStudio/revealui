/**
 * Billing Metrics Tests
 *
 * Covers:
 * - GET /metrics  -  admin-only revenue metrics endpoint
 *   - Auth/access control (401, 403)
 *   - Date range validation (invalid, future, reversed, >365d)
 *   - Response shape (subscription counts, tier breakdown, MRR, events)
 *   - MRR fallback pricing when catalog is empty
 */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks  -  declared before imports so vi.mock hoisting takes effect ─────────

const mockCustomersCreate = vi.fn();
const mockCheckoutSessionsCreate = vi.fn();
const mockBillingPortalSessionsCreate = vi.fn();
const mockSubscriptionsList = vi.fn();
const mockSubscriptionsUpdate = vi.fn();
const mockMeterEventsCreate = vi.fn();
const mockRefundsCreate = vi.fn();

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(
    class {
      customers = { create: mockCustomersCreate };
      checkout = { sessions: { create: mockCheckoutSessionsCreate } };
      billingPortal = { sessions: { create: mockBillingPortalSessionsCreate } };
      subscriptions = { list: mockSubscriptionsList, update: mockSubscriptionsUpdate };
      billing = { meterEvents: { create: mockMeterEventsCreate } };
      refunds = { create: mockRefundsCreate };
    } as unknown as (...args: unknown[]) => unknown,
  ),
}));

vi.mock('@revealui/core/features', () => ({
  isFeatureEnabled: vi.fn(),
  getFeaturesForTier: vi.fn(() => ({})),
}));

vi.mock('@revealui/core/license', () => ({
  normalizePem: (raw: string) => raw.split('\\n').join('\n'),
  readPemEnv: (name: string) => process.env[name],
  coversRenewalBound: vi.fn(() => false),
  generateLicenseKey: vi.fn(),
  resetLicenseState: vi.fn(),
  getMaxAgentTasks: vi.fn(() => 10_000),
}));

vi.mock('@revealui/core/license/mint-client', () => ({
  canMintLicense: vi.fn(() => Boolean(process.env.REVEALUI_LICENSE_PRIVATE_KEY?.trim())),
  mintConfigMissingMessage: vi.fn(() => 'REVEALUI_LICENSE_PRIVATE_KEY not configured'),
  mintLicenseKey: vi.fn().mockResolvedValue('rv-license-key-test-123'),
}));

vi.mock('@revealui/core/observability/logger', () => {
  const mockLog = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: mockLog, createLogger: () => mockLog };
});

// ─── DB Mock ─────────────────────────────────────────────────────────────────

const mockDbSelectChain = {
  from: vi.fn(),
  innerJoin: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  groupBy: vi.fn(),
};

const mockDbInsertChain = { values: vi.fn() };
const mockDbUpdateChain = { set: vi.fn(), where: vi.fn() };

const mockDb = {
  select: vi.fn(),
  insert: vi.fn(),
  delete: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
};

vi.mock('@revealui/db', () => ({
  getClient: vi.fn(() => mockDb),
  DrizzleAuditStore: vi.fn().mockImplementation(
    class {
      append = vi.fn();
    } as unknown as (...args: unknown[]) => unknown,
  ),
}));

vi.mock('@revealui/db/schema', () => ({
  accounts: { id: 'accounts.id', status: 'accounts.status' },
  accountMemberships: {
    id: 'accountMemberships.id',
    accountId: 'accountMemberships.accountId',
    userId: 'accountMemberships.userId',
    status: 'accountMemberships.status',
  },
  accountSubscriptions: {
    id: 'accountSubscriptions.id',
    accountId: 'accountSubscriptions.accountId',
    stripeCustomerId: 'accountSubscriptions.stripeCustomerId',
    status: 'accountSubscriptions.status',
    updatedAt: 'accountSubscriptions.updatedAt',
  },
  accountEntitlements: {
    accountId: 'accountEntitlements.accountId',
    tier: 'accountEntitlements.tier',
    status: 'accountEntitlements.status',
    mode: 'accountEntitlements.mode',
    source: 'accountEntitlements.source',
  },
  billingCatalog: {
    stripePriceId: 'billingCatalog.stripePriceId',
    planId: 'billingCatalog.planId',
    tier: 'billingCatalog.tier',
    metadata: 'billingCatalog.metadata',
    billingModel: 'billingCatalog.billingModel',
    active: 'billingCatalog.active',
  },
  licenses: {
    id: 'licenses.id',
    customerId: 'licenses.customerId',
    subscriptionId: 'licenses.subscriptionId',
    status: 'licenses.status',
    updatedAt: 'licenses.updatedAt',
    tier: 'licenses.tier',
    userId: 'licenses.userId',
    expiresAt: 'licenses.expiresAt',
    licenseKey: 'licenses.licenseKey',
    createdAt: 'licenses.createdAt',
    perpetual: 'licenses.perpetual',
    supportExpiresAt: 'licenses.supportExpiresAt',
  },
  processedWebhookEvents: {
    id: 'processedWebhookEvents.id',
    eventType: 'processedWebhookEvents.eventType',
    processedAt: 'processedWebhookEvents.processedAt',
  },
  users: {
    id: 'users.id',
    stripeCustomerId: 'users.stripeCustomerId',
    email: 'users.email',
    name: 'users.name',
    updatedAt: 'users.updatedAt',
  },
  agentTaskUsage: {
    userId: 'agentTaskUsage.userId',
    overage: 'agentTaskUsage.overage',
    count: 'agentTaskUsage.count',
    cycleStart: 'agentTaskUsage.cycleStart',
  },
  agentCreditBalance: { userId: 'agentCreditBalance.userId' },
}));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((_col: unknown, _val: unknown) => `eq(${String(_col)},${String(_val)})`),
  ne: vi.fn((_col: unknown, _val: unknown) => `ne(${String(_col)},${String(_val)})`),
  and: vi.fn((...args: unknown[]) => `and(${args.join(',')})`),
  desc: vi.fn((_col: unknown) => `desc(${String(_col)})`),
  gt: vi.fn((_col: unknown, _val: unknown) => `gt(${String(_col)},${String(_val)})`),
  gte: vi.fn((_col: unknown, _val: unknown) => `gte(${String(_col)},${String(_val)})`),
  lte: vi.fn((_col: unknown, _val: unknown) => `lte(${String(_col)},${String(_val)})`),
  lt: vi.fn((_col: unknown, _val: unknown) => `lt(${String(_col)},${String(_val)})`),
  isNull: vi.fn((_col: unknown) => `isNull(${String(_col)})`),
  count: vi.fn(() => 'count()'),
  countDistinct: vi.fn((_col: unknown) => `countDistinct(${String(_col)})`),
  sql: Object.assign(
    vi.fn((...args: unknown[]) => `sql(${args.join(',')})`),
    { join: vi.fn((...args: unknown[]) => `sql.join(${args.join(',')})`) },
  ),
}));

vi.mock('../../lib/email.js', () => ({
  sendEmail: vi.fn().mockResolvedValue(undefined),
  sendDisputeReceivedEmail: vi.fn().mockResolvedValue(undefined),
  sendDisputeLostEmail: vi.fn().mockResolvedValue(undefined),
  sendRefundProcessedEmail: vi.fn().mockResolvedValue(undefined),
  sendPaymentFailedEmail: vi.fn().mockResolvedValue(undefined),
  sendCancellationConfirmationEmail: vi.fn().mockResolvedValue(undefined),
  sendGracePeriodStartedEmail: vi.fn().mockResolvedValue(undefined),
  sendLicenseActivatedEmail: vi.fn().mockResolvedValue(undefined),
  sendPaymentReceiptEmail: vi.fn().mockResolvedValue(undefined),
  sendPaymentRecoveredEmail: vi.fn().mockResolvedValue(undefined),
  sendPerpetualLicenseActivatedEmail: vi.fn().mockResolvedValue(undefined),
  sendTierFallbackAlert: vi.fn().mockResolvedValue(undefined),
  sendTrialEndingEmail: vi.fn().mockResolvedValue(undefined),
  sendWebhookFailureAlert: vi.fn().mockResolvedValue(undefined),
  provisionGitHubAccess: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/webhook-emails.js', () => ({
  sendDowngradeConfirmationEmail: vi.fn().mockResolvedValue(undefined),
  sendUpgradeConfirmationEmail: vi.fn().mockResolvedValue(undefined),
  sendLivemodeMismatchAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../middleware/license.js', () => ({
  resetDbStatusCache: vi.fn(),
  requireFeature: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  checkLicenseStatus: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
}));

vi.mock('@revealui/core/error-handling', async () => {
  class MockCircuitBreakerOpenError extends Error {
    constructor() {
      super('Circuit breaker is open');
      this.name = 'CircuitBreakerOpenError';
    }
  }
  return {
    CircuitBreaker: class {
      async execute(fn: () => Promise<unknown>) {
        return fn();
      }
    },
    CircuitBreakerOpenError: MockCircuitBreakerOpenError,
  };
});

// ─── Import under test (after mocks) ─────────────────────────────────────────

import { MRR_TIER_PRICE_FALLBACK_CENTS } from '../../lib/tier-pricing.js';
import billingApp from '../billing.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface UserContext {
  id: string;
  email: string | null;
  name: string;
  role: string;
  emailVerified?: boolean;
  _json?: unknown;
}

const ADMIN_USER: UserContext = {
  id: 'admin',
  email: 'admin@example.com',
  name: 'Admin User',
  role: 'admin',
};

const OWNER_USER: UserContext = {
  id: 'user-owner',
  email: 'owner@example.com',
  name: 'Owner User',
  role: 'owner',
};

const REGULAR_USER: UserContext = {
  id: 'user-regular',
  email: 'user@example.com',
  name: 'Regular User',
  role: 'user',
};

/** GAP-444: founder with engine super-admin marker, DB role still viewer. */
const SUPER_ADMIN_USER: UserContext = {
  id: 'founder',
  email: 'founder@example.com',
  name: 'Founder',
  role: 'viewer',
  emailVerified: true,
  _json: { roles: ['super-admin'] },
};

function createBillingApp(user?: UserContext) {
  const app = new Hono<{ Variables: { user: UserContext | undefined } }>();
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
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

function get(path: string) {
  return new Request(`http://localhost${path}`, { method: 'GET' });
}

// ─── DB chain helpers ────────────────────────────────────────────────────────

let _selectResult: unknown[] = [];
let _selectQueue: unknown[][] = [];

function resetChains() {
  _selectResult = [];
  _selectQueue = [];

  mockDbSelectChain.from.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.innerJoin.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.where.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.orderBy.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.groupBy.mockReturnValue(mockDbSelectChain);

  // Make the chain thenable for `await db.select().from().where()`
  // NOTE: select() sets _selectResult from the queue; then() just reads it.
  Object.defineProperty(mockDbSelectChain, 'then', {
    value(
      onFulfilled?: (value: unknown[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ): Promise<unknown> {
      return Promise.resolve(_selectResult).then(onFulfilled, onRejected);
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(mockDbSelectChain, 'catch', {
    value(onRejected: (reason: unknown) => unknown) {
      return Promise.resolve(_selectResult).catch(onRejected);
    },
    writable: true,
    configurable: true,
  });

  mockDbSelectChain.limit.mockImplementation(() => {
    const result = _selectQueue.length > 0 ? (_selectQueue.shift() ?? []) : _selectResult;
    return Promise.resolve(result);
  });

  mockDbUpdateChain.set.mockReturnValue(mockDbUpdateChain);
  mockDbUpdateChain.where.mockResolvedValue({ rowCount: 1 });

  mockDb.select.mockImplementation(() => {
    if (_selectQueue.length > 0) {
      _selectResult = _selectQueue.shift() ?? [];
    }
    return mockDbSelectChain;
  });
  mockDb.update.mockReturnValue(mockDbUpdateChain);
  mockDb.insert.mockReturnValue(mockDbInsertChain);
  mockDb.transaction.mockImplementation(async (cb: (tx: typeof mockDb) => Promise<unknown>) =>
    cb(mockDb),
  );

  mockSubscriptionsList.mockResolvedValue({ data: [] });
  mockSubscriptionsUpdate.mockResolvedValue({});
}

function queueSelectResults(...results: unknown[][]) {
  _selectQueue = [...results];
}

/**
 * Queue the 4 DB results that GET /metrics expects:
 *  1. [{ activeCount, uniqueCustomers }]  -  subscription stats
 *  2. [{ tier, tierCount }]  -  tier breakdown rows
 *  3. [{ tier, metadata }]  -  catalog prices
 *  4. [{ eventType, processedAt }]  -  recent events (via .limit())
 */
function queueMetricsResults(opts: {
  subStats?: { activeCount: number; uniqueCustomers: number };
  tierRows?: Array<{ tier: string; tierCount: number }>;
  catalogRows?: Array<{ tier: string; metadata: Record<string, unknown> | null }>;
  recentEvents?: Array<{ eventType: string; processedAt: Date }>;
}) {
  const subStats = opts.subStats ?? { activeCount: 0, uniqueCustomers: 0 };
  const tierRows = opts.tierRows ?? [];
  const catalogRows = opts.catalogRows ?? [];
  const recentEvents = opts.recentEvents ?? [];

  // Queries 1-3 resolve via thenable chain, query 4 via .limit()
  queueSelectResults([subStats], tierRows, catalogRows);
  mockDbSelectChain.limit.mockResolvedValue(recentEvents);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Billing Metrics', { timeout: 60_000 }, () => {
  // ──────────────────────────────────────────────────────────────────────────
  // Section A: GET /metrics  -  Auth & Access Control
  // ──────────────────────────────────────────────────────────────────────────

  describe('GET /metrics  -  Auth & Access Control', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      resetChains();
      vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    describe.each(['hosted', '', 'unknown'])('deployment mode "%s"', (mode) => {
      beforeEach(() => {
        vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', mode);
        if (mode === '') delete process.env.REVEALUI_DEPLOYMENT_MODE;
      });

      it.each([
        ['admin', ADMIN_USER],
        ['owner', OWNER_USER],
        ['unverified super-admin', { ...SUPER_ADMIN_USER, emailVerified: false }],
      ] as const)('returns 403 for %s without reading metrics', async (_name, user) => {
        const res = await createBillingApp(user).request(get('/metrics'));
        expect(res.status).toBe(403);
        expect(mockDb.select).not.toHaveBeenCalled();
      });

      it('returns 200 for the verified operator', async () => {
        queueMetricsResults({});
        const res = await createBillingApp(SUPER_ADMIN_USER).request(get('/metrics'));
        expect(res.status).toBe(200);
      });
    });

    describe('Forge mode', () => {
      beforeEach(() => {
        vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
      });

      it.each([
        ['admin', ADMIN_USER],
        ['owner', OWNER_USER],
        ['operator', SUPER_ADMIN_USER],
      ] as const)('returns 200 for %s', async (_name, user) => {
        queueMetricsResults({});
        const res = await createBillingApp(user).request(get('/metrics'));
        expect(res.status).toBe(200);
      });

      it('returns 403 for a regular user', async () => {
        const res = await createBillingApp(REGULAR_USER).request(get('/metrics'));
        expect(res.status).toBe(403);
        expect(mockDb.select).not.toHaveBeenCalled();
      });
    });

    it('returns 401 when not authenticated', async () => {
      const app = createBillingApp(); // no user
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toMatch(/authentication/i);
    });

    it('returns 403 for regular user', async () => {
      const app = createBillingApp(REGULAR_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/operator/i);
    });

    it('returns 403 for admin user', async () => {
      const app = createBillingApp(ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(403);
    });

    it('returns 403 for owner user', async () => {
      const app = createBillingApp(OWNER_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(403);
    });

    it('returns 200 for platform super-admin (GAP-444)', async () => {
      queueMetricsResults({});
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Section B: GET /metrics  -  Date Range Validation
  // ──────────────────────────────────────────────────────────────────────────

  describe('GET /metrics  -  Date Range Validation', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      resetChains();
    });

    it('rejects invalid "from" date format', async () => {
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics?from=not-a-date'));

      // OpenAPI schema validation catches non-datetime strings
      expect(res.status).toBeGreaterThanOrEqual(400);
    });

    it('rejects invalid "to" date format', async () => {
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics?to=garbage'));

      expect(res.status).toBeGreaterThanOrEqual(400);
    });

    it('rejects "from" >= "to"', async () => {
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(
        get('/metrics?from=2024-06-15T00:00:00.000Z&to=2024-06-15T00:00:00.000Z'),
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/before/i);
    });

    it('rejects future dates', async () => {
      const futureDate = new Date(Date.now() + 86_400_000 * 30).toISOString();
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get(`/metrics?to=${futureDate}`));

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/future/i);
    });

    it('rejects date range exceeding 365 days', async () => {
      const twoYearsAgo = new Date(Date.now() - 730 * 86_400_000).toISOString();
      const oneYearAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get(`/metrics?from=${twoYearsAgo}&to=${oneYearAgo}`));

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/365/);
    });

    it('accepts valid custom date range', async () => {
      queueMetricsResults({});
      const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const to = new Date(Date.now() - 86_400_000).toISOString();
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get(`/metrics?from=${from}&to=${to}`));

      expect(res.status).toBe(200);
    });

    it('uses default 30-day range when no params given', async () => {
      queueMetricsResults({});
      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      // Route runs without error, proving defaults work
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Section C: GET /metrics  -  Response Data
  // ──────────────────────────────────────────────────────────────────────────

  describe('GET /metrics  -  Response Data', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      resetChains();
    });

    it('returns correct subscription counts', async () => {
      queueMetricsResults({
        subStats: { activeCount: 42, uniqueCustomers: 38 },
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.activeSubscriptions).toBe(42);
      expect(body.totalCustomers).toBe(38);
    });

    it('returns correct tier breakdown', async () => {
      queueMetricsResults({
        tierRows: [
          { tier: 'pro', tierCount: 15 },
          { tier: 'max', tierCount: 8 },
          { tier: 'enterprise', tierCount: 2 },
        ],
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tierBreakdown).toEqual({ pro: 15, max: 8, enterprise: 2 });
    });

    it('calculates MRR from catalog prices', async () => {
      queueMetricsResults({
        tierRows: [
          { tier: 'pro', tierCount: 10 },
          { tier: 'max', tierCount: 5 },
        ],
        catalogRows: [
          { tier: 'pro', metadata: { unitAmountCents: 4900 } },
          { tier: 'max', metadata: { unitAmountCents: 29900 } },
        ],
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      // MRR = (10 * 4900) + (5 * 29900) = 49000 + 149500 = 198500
      expect(body.mrr).toBe(198_500);
    });

    it('uses fallback tier prices when catalog is empty', async () => {
      queueMetricsResults({
        tierRows: [
          { tier: 'pro', tierCount: 3 },
          { tier: 'max', tierCount: 1 },
          { tier: 'enterprise', tierCount: 1 },
        ],
        catalogRows: [], // no catalog entries
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      const expectedMrr =
        3 * MRR_TIER_PRICE_FALLBACK_CENTS.pro +
        1 * MRR_TIER_PRICE_FALLBACK_CENTS.max +
        1 * MRR_TIER_PRICE_FALLBACK_CENTS.enterprise;
      expect(body.mrr).toBe(expectedMrr);
    });

    it('returns recent events with type mapping', async () => {
      const now = new Date();
      queueMetricsResults({
        recentEvents: [
          { eventType: 'checkout.session.completed', processedAt: now },
          { eventType: 'customer.subscription.deleted', processedAt: now },
          { eventType: 'invoice.payment_succeeded', processedAt: now },
          { eventType: 'invoice.payment_failed', processedAt: now },
        ],
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.recentEvents).toHaveLength(4);
      expect(body.recentEvents[0].type).toBe('subscription_created');
      expect(body.recentEvents[1].type).toBe('subscription_cancelled');
      expect(body.recentEvents[2].type).toBe('payment_succeeded');
      expect(body.recentEvents[3].type).toBe('payment_failed');
      // All events have tier: 'unknown' (route doesn't resolve tier from events)
      for (const event of body.recentEvents) {
        expect(event.tier).toBe('unknown');
        expect(event.createdAt).toBe(now.toISOString());
      }
    });

    it('returns zero data for fresh deployment', async () => {
      queueMetricsResults({});

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.activeSubscriptions).toBe(0);
      expect(body.totalCustomers).toBe(0);
      expect(body.mrr).toBe(0);
      expect(body.tierBreakdown).toEqual({ pro: 0, max: 0, enterprise: 0 });
      expect(body.recentEvents).toEqual([]);
    });

    it('handles mixed tier counts with partial catalog coverage', async () => {
      queueMetricsResults({
        subStats: { activeCount: 7, uniqueCustomers: 6 },
        tierRows: [
          { tier: 'pro', tierCount: 5 },
          { tier: 'enterprise', tierCount: 2 },
          // no 'max' entitlements
        ],
        catalogRows: [
          { tier: 'pro', metadata: { unitAmountCents: 3900 } }, // custom price
          // enterprise not in catalog  -  falls back to 149900
        ],
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tierBreakdown).toEqual({ pro: 5, max: 0, enterprise: 2 });
      // MRR = (5 * 3900) + (0 * anything) + (2 * 0) = 19500 (Enterprise is inquire only; fallback 0)
      expect(body.mrr).toBe(19_500);
    });

    it('ignores unknown tiers in breakdown', async () => {
      queueMetricsResults({
        tierRows: [
          { tier: 'pro', tierCount: 1 },
          { tier: 'unknown_tier', tierCount: 99 }, // not pro/max/enterprise
        ],
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tierBreakdown).toEqual({ pro: 1, max: 0, enterprise: 0 });
      // Only pro contributes to MRR
      expect(body.mrr).toBe(4900);
    });

    it('skips catalog entries with invalid metadata', async () => {
      queueMetricsResults({
        tierRows: [{ tier: 'pro', tierCount: 2 }],
        catalogRows: [
          { tier: 'pro', metadata: null }, // null metadata
          { tier: 'max', metadata: { unitAmountCents: 'not-a-number' } }, // NaN
        ],
      });

      const app = createBillingApp(SUPER_ADMIN_USER);
      const res = await app.request(get('/metrics'));

      expect(res.status).toBe(200);
      const body = await res.json();
      // Falls back to FALLBACK_TIER_PRICE_CENTS for pro (4900)
      expect(body.mrr).toBe(2 * 4900);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Section D: POST /rvui-payment  -  Disabled Endpoint
  // ──────────────────────────────────────────────────────────────────────────
});
