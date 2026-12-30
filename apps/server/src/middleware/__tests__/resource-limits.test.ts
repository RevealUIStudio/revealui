import {
  accountEntitlements,
  accountMemberships,
  licenses,
  pages,
  sites,
} from '@revealui/db/schema';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ plan: 'free' as 'free' | 'pro' | 'enterprise' }));

vi.mock('@revealui/core/license', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@revealui/core/license')>();
  const { PLAN_LIMITS: plans } = await import('@revealui/contracts/pricing');
  return {
    ...actual,
    getCurrentPlanLimits: () => plans[state.plan],
    getPublicKeys: () => [],
  };
});

vi.mock('@revealui/core/observability/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@revealui/config/stripe-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/config/stripe-mode')>()),
  getConfiguredStripeMode: () => 'test',
}));

import { assertPageWithinPlan } from '../../lib/content-plan-limits.js';
import { errorHandler } from '../error.js';
import { enforceSiteLimit, enforceUserLimit } from '../resource-limits.js';

interface Fixture {
  sites?: Record<string, unknown>[];
  pages?: Record<string, unknown>[];
  memberships?: Record<string, unknown>[];
  entitlements?: Record<string, unknown>[];
  licenses?: Record<string, unknown>[];
}

function createMockDb(fixture: Fixture = {}) {
  return {
    select: vi.fn(() => {
      let rows: Record<string, unknown>[] = [];
      const chain = Promise.resolve().then(() => rows) as Promise<Record<string, unknown>[]> &
        Record<string, unknown>;
      chain.from = (table: unknown) => {
        if (table === sites) rows = fixture.sites ?? [];
        else if (table === pages) rows = fixture.pages ?? [];
        else if (table === accountMemberships) rows = fixture.memberships ?? [];
        else if (table === accountEntitlements) rows = fixture.entitlements ?? [];
        else if (table === licenses) rows = fixture.licenses ?? [];
        else rows = [];
        return chain;
      };
      for (const method of ['where', 'orderBy', 'limit']) chain[method] = () => chain;
      return chain;
    }),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper  -  Hono Variables type requires loose typing in tests
type TestVariables = { db: any; user: any };

function siteApp(db: unknown, authenticated = true) {
  const app = new Hono<{ Variables: TestVariables }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    if (authenticated) c.set('user', { id: 'user-1' });
    await next();
  });
  app.use(
    '*',
    enforceSiteLimit(() => sites),
  );
  app.post('/sites', (c) => c.json({ created: true }, 201));
  app.onError(errorHandler);
  return app;
}

const existing = (...domains: string[]) =>
  domains.map((domain, i) => ({
    id: `site-${i}`,
    ownerId: 'user-1',
    settings: { domain },
    status: 'published',
  }));

function post(db: unknown, body?: unknown) {
  return siteApp(db).request('/sites', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  state.plan = 'free';
  vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('enforceSiteLimit', () => {
  it('passes when under the site limit', async () => {
    const db = createMockDb({ sites: existing('acme.com') });
    expect((await post(db, { domain: 'docs.acme.com' })).status).toBe(201);
  });

  it('returns 403 when at the site limit', async () => {
    const db = createMockDb({
      sites: existing('acme.com', 'docs.acme.com', 'staging.acme.com'),
    });
    const res = await post(db, { domain: 'blog.acme.com' });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('Free includes 1 root domain + 2 subdomains');
  });

  it('rejects a second root domain on Pro', async () => {
    state.plan = 'pro';
    const db = createMockDb({ sites: existing('acme.com') });
    const res = await post(db, { domain: 'other.com' });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('Root domain limit reached');
    expect((await post(db, { domain: 'portal.acme.com' })).status).toBe(201);
  });

  it('skips limit check for enterprise (Infinity)', async () => {
    state.plan = 'enterprise';
    const db = createMockDb();
    expect((await post(db)).status).toBe(201);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('returns 401 when user is not authenticated', async () => {
    const res = await siteApp(createMockDb(), false).request('/sites', { method: 'POST' });
    expect(res.status).toBe(401);
  });
});

describe('enforceUserLimit', () => {
  it.each(['forge', 'hosted'])('allows unlimited team seats in %s mode', async (mode) => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', mode);
    const db = createMockDb();
    const app = new Hono<{ Variables: TestVariables }>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      await next();
    });
    app.use('*', enforceUserLimit(vi.fn() as never));
    app.post('/users', (c) => c.json({ created: true }, 201));
    app.onError(errorHandler);
    const res = await app.request('/users', { method: 'POST' });
    expect(res.status).toBe(201);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('published page limits', () => {
  type Db = Parameters<typeof assertPageWithinPlan>[0];

  it('allows ten published pages on Free and rejects the eleventh', async () => {
    const ok = createMockDb({ sites: existing('acme.com'), pages: [{ value: 9 }] });
    await expect(
      assertPageWithinPlan(ok as unknown as Db, 'site-0', null, 'published'),
    ).resolves.toBeUndefined();
    const full = createMockDb({ sites: existing('acme.com'), pages: [{ value: 10 }] });
    await expect(
      assertPageWithinPlan(full as unknown as Db, 'site-0', null, 'published'),
    ).rejects.toMatchObject({ status: 403, code: 'PLAN_LIMIT_REACHED' });
    await expect(
      assertPageWithinPlan(full as unknown as Db, 'site-0', null, 'scheduled'),
    ).rejects.toThrow('Published page limit reached');
  });

  it('does not count drafts or block edits to already published pages', async () => {
    const db = createMockDb();
    await assertPageWithinPlan(db as unknown as Db, 'site-0', null, 'draft');
    await assertPageWithinPlan(db as unknown as Db, 'site-0', 'p1', 'published', 'published');
    expect(db.select).not.toHaveBeenCalled();
  });

  it('uses the hosted account entitlement, including legacy stored caps', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const fixture: Fixture = {
      sites: existing('acme.com'),
      pages: [{ value: 50 }],
      memberships: [{ accountId: 'a1', userId: 'user-1', role: 'owner' }],
      entitlements: [
        {
          tier: 'pro',
          status: 'active',
          graceUntil: null,
          limits: { maxSites: 5, maxUsers: 25, maxAgentTasks: 10_000 },
        },
      ],
    };
    await expect(
      assertPageWithinPlan(createMockDb(fixture) as unknown as Db, 'site-0', null, 'published'),
    ).resolves.toBeUndefined();
    fixture.entitlements = [{ tier: 'pro', status: 'revoked', graceUntil: null, limits: {} }];
    await expect(
      assertPageWithinPlan(createMockDb(fixture) as unknown as Db, 'site-0', null, 'published'),
    ).rejects.toThrow('Published page limit reached');
  });
});
