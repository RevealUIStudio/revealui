/**
 * Content plan limits (root domains, subdomains, published pages).
 *
 * Runs against a real in-memory PostgreSQL (PGlite) so the scope queries,
 * membership and entitlement reads, and page counts are exercised as written.
 */

import type { Database } from '@revealui/db/client';
import {
  accountEntitlements,
  accountMemberships,
  accounts,
  licenses,
  pages,
  sites,
} from '@revealui/db/schema';
import { createTestDb, seedTestUser, type TestDb } from '@revealui/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: TestDb;

vi.mock('@revealui/core/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  assertPageWithinPlan,
  assertPublishingSessionWithinPlan,
  assertRestoredSitePagesWithinPlan,
  assertSiteWithinPlan,
  countsTowardPageLimit,
  PlanLimitError,
  resolveContentPlan,
} from '../content-plan-limits.js';

const db = () => testDb.drizzle as unknown as Database;

let seq = 0;
const uid = (prefix: string) => `${prefix}-${++seq}`;

async function addSite(
  ownerId: string,
  opts: { settings?: unknown; status?: string; deletedAt?: Date } = {},
): Promise<string> {
  const id = uid('site');
  await testDb.drizzle.insert(sites).values({
    id,
    ownerId,
    name: id,
    slug: id,
    status: opts.status ?? 'published',
    settings: opts.settings ?? null,
    deletedAt: opts.deletedAt ?? null,
  });
  return id;
}

async function addPage(siteId: string, status: string, deletedAt: Date | null = null) {
  const id = uid('page');
  await testDb.drizzle.insert(pages).values({
    id,
    siteId,
    title: id,
    slug: id,
    path: `/${id}`,
    status,
    deletedAt,
  });
  return id;
}

async function addAccountWithOwner(ownerId: string, extraMembers: string[] = []) {
  const accountId = uid('acct');
  await testDb.drizzle.insert(accounts).values({ id: accountId, name: accountId, slug: accountId });
  const base = Date.now() - 100_000;
  await testDb.drizzle.insert(accountMemberships).values({
    id: uid('mem'),
    accountId,
    userId: ownerId,
    role: 'owner',
    status: 'active',
    createdAt: new Date(base),
  });
  for (const m of extraMembers) {
    await testDb.drizzle.insert(accountMemberships).values({
      id: uid('mem'),
      accountId,
      userId: m,
      role: 'member',
      status: 'active',
      createdAt: new Date(base + 1000),
    });
  }
  return accountId;
}

async function addEntitlement(
  accountId: string,
  tier: string,
  status = 'active',
  graceUntil: Date | null = null,
) {
  await testDb.drizzle.insert(accountEntitlements).values({
    accountId,
    planId: tier,
    tier,
    status,
    mode: 'test',
    graceUntil,
  });
}

async function addLicense(
  userId: string,
  tier: string,
  opts: { perpetual?: boolean; expiresAt?: Date | null; status?: string; mode?: string } = {},
) {
  await testDb.drizzle.insert(licenses).values({
    id: uid('lic'),
    userId,
    licenseKey: 'unsigned-test-license',
    tier,
    customerId: 'cus_test',
    status: opts.status ?? 'active',
    perpetual: opts.perpetual ?? false,
    expiresAt: opts.expiresAt ?? null,
    mode: opts.mode ?? 'test',
  });
}

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
  vi.unstubAllEnvs();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const t of [
    'pages',
    'sites',
    'licenses',
    'account_entitlements',
    'account_memberships',
    'accounts',
    'users',
  ]) {
    await testDb.drizzle.execute(sql.raw(`DELETE FROM "${t}"`));
  }
});

describe('countsTowardPageLimit', () => {
  it('counts published and scheduled pages only', () => {
    expect(countsTowardPageLimit('published')).toBe(true);
    expect(countsTowardPageLimit('scheduled')).toBe(true);
    expect(countsTowardPageLimit('draft')).toBe(false);
    expect(countsTowardPageLimit(null)).toBe(false);
    expect(countsTowardPageLimit(undefined)).toBe(false);
  });
});

describe('PlanLimitError', () => {
  it('carries the 403 plan limit code', () => {
    const err = new PlanLimitError('limit');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('PlanLimitError');
    expect(err.code).toBe('PLAN_LIMIT_REACHED');
    expect(err.statusCode).toBe(403);
  });
});

describe('resolveContentPlan on self-hosted Forge', () => {
  it('uses the deployment license limits and scopes to the whole deployment', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const scope = await resolveContentPlan(db(), 'anyone');
    expect(scope.memberIds).toBeNull();
    expect(scope.limits.pages).toBe(10);
    expect(scope.limits.rootDomains).toBe(1);
  });
});

describe('resolveContentPlan on hosted', () => {
  const hosted = () => vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');

  it('falls back to Free for a user with no account membership', async () => {
    hosted();
    const user = await seedTestUser(testDb.drizzle);
    const scope = await resolveContentPlan(db(), user.id);
    expect(scope.memberIds).toEqual([user.id]);
    expect(scope.limits.pages).toBe(10);
  });

  it('uses an active account entitlement and includes every active member in scope', async () => {
    hosted();
    const owner = await seedTestUser(testDb.drizzle);
    const member = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id, [member.id]);
    await addEntitlement(accountId, 'pro');

    const scope = await resolveContentPlan(db(), member.id);
    expect(scope.memberIds).toEqual(expect.arrayContaining([owner.id, member.id]));
    expect(scope.limits.pages).toBeNull();
    expect(scope.limits.subdomains).toBeNull();
  });

  it('ignores an entitlement that is no longer usable', async () => {
    hosted();
    const owner = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id);
    await addEntitlement(accountId, 'pro', 'canceled', new Date(Date.now() - 86_400_000));

    const scope = await resolveContentPlan(db(), owner.id);
    expect(scope.limits.pages).toBe(10);
  });

  it('keeps a past_due entitlement that is still inside its grace period', async () => {
    hosted();
    const owner = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id);
    await addEntitlement(accountId, 'pro', 'past_due', new Date(Date.now() + 86_400_000));

    const scope = await resolveContentPlan(db(), owner.id);
    expect(scope.limits.pages).toBeNull();
  });

  it('upgrades to the best active license held by the account owner', async () => {
    hosted();
    const owner = await seedTestUser(testDb.drizzle);
    const member = await seedTestUser(testDb.drizzle);
    await addAccountWithOwner(owner.id, [member.id]);
    await addLicense(owner.id, 'pro', { perpetual: true });

    const scope = await resolveContentPlan(db(), member.id);
    expect(scope.limits.pages).toBeNull();
  });

  it('skips licenses expired beyond the 3 day grace and licenses from the other Stripe mode', async () => {
    hosted();
    const owner = await seedTestUser(testDb.drizzle);
    await addAccountWithOwner(owner.id);
    await addLicense(owner.id, 'pro', { expiresAt: new Date(Date.now() - 10 * 86_400_000) });
    await addLicense(owner.id, 'enterprise', { mode: 'live' });

    const scope = await resolveContentPlan(db(), owner.id);
    expect(scope.limits.pages).toBe(10);
  });

  it('ranks enterprise above paid plans and paid plans above Free', async () => {
    hosted();
    const owner = await seedTestUser(testDb.drizzle);
    await addAccountWithOwner(owner.id);
    await addLicense(owner.id, 'pro');
    await addLicense(owner.id, 'enterprise');

    const scope = await resolveContentPlan(db(), owner.id);
    expect(scope.limits.rootDomains).toBeNull();
  });
});

describe('assertSiteWithinPlan (Forge, Free limits)', () => {
  const forge = () => vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');

  it('allows a consultation delivery site without checking limits', async () => {
    forge();
    await expect(
      assertSiteWithinPlan(db(), 'owner', {
        settings: { consultation: true, domain: 'a.example' },
      }),
    ).resolves.toBeUndefined();
  });

  it('allows the first root domain plus two subdomains', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    await addSite(owner.id, { settings: { domain: 'example.com' } });
    await addSite(owner.id, { settings: { domain: 'blog.example.com' } });
    await expect(
      assertSiteWithinPlan(db(), owner.id, { settings: { domain: 'shop.example.com' } }),
    ).resolves.toBeUndefined();
  });

  it('rejects a third subdomain on Free', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    await addSite(owner.id, { settings: { domain: 'example.com' } });
    await addSite(owner.id, { settings: { domain: 'blog.example.com' } });
    await addSite(owner.id, { settings: { domain: 'shop.example.com' } });
    await expect(
      assertSiteWithinPlan(db(), owner.id, { settings: { domain: 'docs.example.com' } }),
    ).rejects.toBeInstanceOf(PlanLimitError);
  });

  it('rejects a second root domain on Free', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    await addSite(owner.id, { settings: { domain: 'example.com' } });
    await expect(
      assertSiteWithinPlan(db(), owner.id, { settings: { domain: 'other.org' } }),
    ).rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
  });

  it('ignores archived and deleted sites when counting', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    await addSite(owner.id, { settings: { domain: 'example.com' } });
    await addSite(owner.id, { settings: { domain: 'a.other.org' }, status: 'archived' });
    await addSite(owner.id, { settings: { domain: 'b.third.net' }, deletedAt: new Date() });
    await expect(
      assertSiteWithinPlan(db(), owner.id, { settings: { domain: 'blog.example.com' } }),
    ).resolves.toBeUndefined();
  });

  it('lets an existing site be edited in place without counting itself twice', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    const first = await addSite(owner.id, { settings: { domain: 'example.com' } });
    await addSite(owner.id, { settings: { domain: 'blog.example.com' } });
    await addSite(owner.id, { settings: { domain: 'shop.example.com' } });
    await expect(
      assertSiteWithinPlan(db(), owner.id, {
        id: first,
        settings: { domain: 'example.com' },
        status: 'published',
      }),
    ).resolves.toBeUndefined();
  });

  it('always allows archiving a site', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    const first = await addSite(owner.id, { settings: { domain: 'example.com' } });
    await addSite(owner.id, { settings: { domain: 'other.org' } });
    await expect(
      assertSiteWithinPlan(db(), owner.id, {
        id: first,
        settings: { domain: 'example.com' },
        status: 'archived',
      }),
    ).resolves.toBeUndefined();
  });

  it('does not limit sites on an unlimited plan', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const owner = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id);
    await addEntitlement(accountId, 'enterprise');
    await addSite(owner.id, { settings: { domain: 'example.com' } });
    await expect(
      assertSiteWithinPlan(db(), owner.id, { settings: { domain: 'other.org' } }),
    ).resolves.toBeUndefined();
  });
});

describe('assertPageWithinPlan (Forge, Free limit of 10 pages)', () => {
  const forge = () => vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');

  it('does not count drafts', async () => {
    forge();
    await expect(assertPageWithinPlan(db(), 'missing', null, 'draft')).resolves.toBeUndefined();
  });

  it('does not re-count a page that is already published or scheduled', async () => {
    forge();
    await expect(
      assertPageWithinPlan(db(), 'missing', 'page-x', 'published', 'scheduled'),
    ).resolves.toBeUndefined();
  });

  it('returns when the site does not exist or is a consultation delivery', async () => {
    forge();
    await expect(assertPageWithinPlan(db(), 'missing', null, 'published')).resolves.toBeUndefined();
  });

  it('allows publishing while fewer than 10 pages are live', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id);
    for (let i = 0; i < 9; i++) await addPage(site, i % 2 ? 'scheduled' : 'published');
    await addPage(site, 'draft');
    await addPage(site, 'published', new Date());
    await expect(assertPageWithinPlan(db(), site, null, 'published')).resolves.toBeUndefined();
  });

  it('rejects the 11th live page', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id);
    for (let i = 0; i < 10; i++) await addPage(site, 'published');
    await expect(assertPageWithinPlan(db(), site, null, 'scheduled')).rejects.toThrow(
      /Published page limit reached \(10\/10\)/,
    );
  });

  it('excludes the page being published from the used count', async () => {
    forge();
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await addPage(site, 'published'));
    await expect(
      assertPageWithinPlan(db(), site, ids[0] ?? null, 'published', 'draft'),
    ).resolves.toBeUndefined();
  });

  it('returns when the only sites in scope are consultation deliveries', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id, { status: 'archived' });
    await expect(assertPageWithinPlan(db(), site, null, 'published')).resolves.toBeUndefined();
  });

  it('does not limit pages on a plan with unlimited pages', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const owner = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id);
    await addEntitlement(accountId, 'pro');
    const site = await addSite(owner.id);
    for (let i = 0; i < 12; i++) await addPage(site, 'published');
    await expect(assertPageWithinPlan(db(), site, null, 'published')).resolves.toBeUndefined();
  });
});

describe('assertRestoredSitePagesWithinPlan', () => {
  it('returns when the target is missing or a consultation delivery', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    await expect(
      assertRestoredSitePagesWithinPlan(db(), 'missing', owner.id),
    ).resolves.toBeUndefined();
  });

  it('returns when the archived site has no live pages to restore', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    const archived = await addSite(owner.id, { status: 'archived' });
    await addPage(archived, 'draft');
    await expect(
      assertRestoredSitePagesWithinPlan(db(), archived, owner.id),
    ).resolves.toBeUndefined();
  });

  it('allows a restore that stays within the page limit', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    const live = await addSite(owner.id);
    for (let i = 0; i < 5; i++) await addPage(live, 'published');
    const archived = await addSite(owner.id, { status: 'archived' });
    for (let i = 0; i < 5; i++) await addPage(archived, 'published');
    await expect(
      assertRestoredSitePagesWithinPlan(db(), archived, owner.id),
    ).resolves.toBeUndefined();
  });

  it('rejects a restore that would exceed the page limit', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    const live = await addSite(owner.id);
    for (let i = 0; i < 8; i++) await addPage(live, 'published');
    const archived = await addSite(owner.id, { status: 'archived' });
    for (let i = 0; i < 3; i++) await addPage(archived, 'scheduled');
    await expect(assertRestoredSitePagesWithinPlan(db(), archived, owner.id)).rejects.toThrow(
      /Unpublish pages before restoring/,
    );
  });

  it('does not limit restores on a plan with unlimited pages', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const owner = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id);
    await addEntitlement(accountId, 'pro');
    const archived = await addSite(owner.id, { status: 'archived' });
    await addPage(archived, 'published');
    await expect(
      assertRestoredSitePagesWithinPlan(db(), archived, owner.id),
    ).resolves.toBeUndefined();
  });
});

describe('assertPublishingSessionWithinPlan', () => {
  it('returns when the session publishes no new pages', async () => {
    await expect(
      assertPublishingSessionWithinPlan(db(), 'missing', [{ id: 'p', status: 'published' }]),
    ).resolves.toBeUndefined();
  });

  it('returns when the site is missing or a consultation delivery', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    await expect(
      assertPublishingSessionWithinPlan(db(), 'missing', [{ id: 'p', status: 'draft' }]),
    ).resolves.toBeUndefined();
  });

  it('allows a session that fits in the remaining page slots', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id);
    for (let i = 0; i < 8; i++) await addPage(site, 'published');
    await expect(
      assertPublishingSessionWithinPlan(db(), site, [
        { id: 'a', status: 'draft' },
        { id: 'b', status: 'draft' },
      ]),
    ).resolves.toBeUndefined();
  });

  it('rejects a session that would exceed the page limit', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id);
    for (let i = 0; i < 9; i++) await addPage(site, 'published');
    await expect(
      assertPublishingSessionWithinPlan(db(), site, [
        { id: 'a', status: 'draft' },
        { id: 'b', status: 'draft' },
      ]),
    ).rejects.toBeInstanceOf(PlanLimitError);
  });

  it('returns when no live sites are in scope', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const owner = await seedTestUser(testDb.drizzle);
    const site = await addSite(owner.id, { status: 'archived' });
    await expect(
      assertPublishingSessionWithinPlan(db(), site, [{ id: 'a', status: 'draft' }]),
    ).resolves.toBeUndefined();
  });

  it('does not limit sessions on a plan with unlimited pages', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const owner = await seedTestUser(testDb.drizzle);
    const accountId = await addAccountWithOwner(owner.id);
    await addEntitlement(accountId, 'pro');
    const site = await addSite(owner.id);
    await expect(
      assertPublishingSessionWithinPlan(db(), site, [{ id: 'a', status: 'draft' }]),
    ).resolves.toBeUndefined();
  });
});
