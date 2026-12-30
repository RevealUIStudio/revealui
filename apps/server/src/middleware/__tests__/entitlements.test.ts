import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Fluent select chain for resolveActiveMembership + entitlement lookup. */
const mockDbSelectChain = {
  from: vi.fn(),
  innerJoin: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
};

const mockDb = {
  select: vi.fn(),
};

vi.mock('@revealui/auth/platform-operator', () => ({
  isPlatformOperatorUser: vi.fn(() => false),
  ensurePlatformOperatorEntitlement: vi.fn(),
}));

vi.mock('@revealui/db', () => ({
  getClient: vi.fn(() => mockDb),
}));

vi.mock('@revealui/db/schema', () => ({
  accountMemberships: {
    accountId: 'account_memberships.accountId',
    userId: 'account_memberships.userId',
    role: 'account_memberships.role',
    status: 'account_memberships.status',
    createdAt: 'account_memberships.createdAt',
  },
  accounts: {
    id: 'accounts.id',
    slug: 'accounts.slug',
  },
  accountEntitlements: {
    accountId: 'account_entitlements.accountId',
    mode: 'account_entitlements.mode',
    tier: 'account_entitlements.tier',
    status: 'account_entitlements.status',
    graceUntil: 'account_entitlements.graceUntil',
    features: 'account_entitlements.features',
    limits: 'account_entitlements.limits',
    cogsBreakerTrippedAt: 'account_entitlements.cogsBreakerTrippedAt',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => `and(${args.join(',')})`),
  asc: vi.fn((_col: unknown) => `asc(${String(_col)})`),
  eq: vi.fn((_col: unknown, _val: unknown) => `eq(${String(_col)},${String(_val)})`),
  or: vi.fn((...args: unknown[]) => `or(${args.join(',')})`),
}));

import {
  ensurePlatformOperatorEntitlement,
  isPlatformOperatorUser,
} from '@revealui/auth/platform-operator';
import { entitlementMiddleware, getEntitlementsFromContext } from '../entitlements.js';
import { errorHandler } from '../error.js';

let selectResults: unknown[][] = [];

function createApp(user?: { id: string }) {
  const app = new Hono<{ Variables: { user?: { id: string }; entitlements?: unknown } }>();
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
    await next();
  });
  app.use('*', entitlementMiddleware());
  app.get('/test', (c) => c.json(getEntitlementsFromContext(c)));
  app.onError(errorHandler);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isPlatformOperatorUser).mockReturnValue(false);
  selectResults = [];
  mockDbSelectChain.from.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.innerJoin.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.where.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.orderBy.mockReturnValue(mockDbSelectChain);
  mockDbSelectChain.limit.mockImplementation(() => Promise.resolve(selectResults.shift() ?? []));
  mockDb.select.mockReturnValue(mockDbSelectChain);
});

afterEach(() => {
  selectResults = [];
});

describe('entitlementMiddleware', () => {
  it.each([
    'revoked',
    'expired',
  ])('removes paid features and limits from %s entitlements even with a future grace date', async (status) => {
    selectResults = [
      [{ accountId: 'acct_1', role: 'owner' }],
      [
        {
          tier: 'pro',
          status,
          graceUntil: new Date(Date.now() + 86_400_000),
          features: { ai: true, auditLog: true },
          limits: { maxSites: 5 },
        },
      ],
    ];

    const res = await createApp({ id: 'user-1' }).request('/test');
    const body = (await res.json()) as { tier: string; features: object; limits: object };

    expect(res.status).toBe(200);
    expect(body.tier).toBe('free');
    expect(body.features).toEqual({});
    expect(body.limits).toEqual({
      maxSites: 3,
      maxRootDomains: 1,
      maxSubdomains: 2,
      maxPages: 10,
    });
  });

  it('attaches free entitlements for anonymous requests', async () => {
    const app = createApp();
    const res = await app.request('/test');
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.tier).toBe('free');
    expect(body.accountId).toBeNull();
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('attaches free entitlements when the user has no active membership', async () => {
    selectResults = [[]];

    const app = createApp({ id: 'user-1' });
    const res = await app.request('/test');
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.userId).toBe('user-1');
    expect(body.tier).toBe('free');
    expect(body.accountId).toBeNull();
  });

  it('attaches account entitlements for an active membership', async () => {
    selectResults = [
      [{ accountId: 'acct_1', role: 'owner' }],
      [
        {
          tier: 'pro',
          status: 'active',
          features: { ai: true },
          limits: { maxSites: 5, maxUsers: 25 },
        },
      ],
    ];

    const app = createApp({ id: 'user-1' });
    const res = await app.request('/test');
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.accountId).toBe('acct_1');
    expect(body.membershipRole).toBe('owner');
    expect(body.tier).toBe('pro');
    expect(body.subscriptionStatus).toBe('active');
    expect(body.features).toEqual({ ai: true });
  });

  it('falls back to free tier when membership exists but entitlement row does not', async () => {
    selectResults = [[{ accountId: 'acct_1', role: 'member' }], []];

    const app = createApp({ id: 'user-1' });
    const res = await app.request('/test');
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.accountId).toBe('acct_1');
    expect(body.tier).toBe('free');
    expect(body.membershipRole).toBe('member');
    expect(body.subscriptionStatus).toBeNull();
  });

  it('heals a platform operator onto an enterprise grant before attaching', async () => {
    vi.mocked(isPlatformOperatorUser).mockReturnValue(true);
    vi.mocked(ensurePlatformOperatorEntitlement).mockResolvedValue({
      accountId: 'acct_1',
      wrote: true,
    });
    selectResults = [
      [{ accountId: 'acct_1', role: 'owner' }],
      [
        {
          tier: 'enterprise',
          status: 'active',
          features: { ai: true },
          limits: { maxAgentTasks: Number.MAX_SAFE_INTEGER },
        },
      ],
    ];

    const app = createApp({ id: 'user-1' });
    const res = await app.request('/test');
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(ensurePlatformOperatorEntitlement).toHaveBeenCalledWith({
      userId: 'user-1',
    });
    expect(body.tier).toBe('enterprise');
    expect(body.features).toEqual({ ai: true });
  });

  it('does not fail the request when the operator grant throws', async () => {
    vi.mocked(isPlatformOperatorUser).mockReturnValue(true);
    vi.mocked(ensurePlatformOperatorEntitlement).mockRejectedValue(new Error('db down'));
    selectResults = [
      [{ accountId: 'acct_1', role: 'owner' }],
      [
        {
          tier: 'free',
          status: 'active',
          features: { ai: false },
          limits: {},
        },
      ],
    ];

    const app = createApp({ id: 'user-1' });
    const res = await app.request('/test');
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.tier).toBe('free');
  });
});
