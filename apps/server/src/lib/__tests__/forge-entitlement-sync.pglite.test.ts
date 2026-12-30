/**
 * Forge entitlement sync against a REAL migrated schema (PGlite).
 *
 * Covers the guards the sync depends on (hosted and unset modes never run, a
 * foreign entitlement is never overwritten, an unverified key writes nothing,
 * super-admins never receive an owner membership) and the end-to-end result:
 * after the sync, the real entitlement middleware resolves the tier the key
 * carries and the real license-status query finds the registered row.
 */
import { getConfiguredStripeMode } from '@revealui/config/stripe-mode';
import type { LicensePayload } from '@revealui/core/license';
import { logger } from '@revealui/core/observability/logger';
import type { Database } from '@revealui/db/client';
import {
  accountEntitlements,
  accountMemberships,
  accounts,
  licenses,
  users,
} from '@revealui/db/schema';
import { createTestDb, seedTestUser, type TestDb } from '@revealui/db/testing';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The entitlement middleware and the platform-operator helper both call
// getClient(); point them at the PGlite database for the end-to-end cases.
let activeDb: TestDb | null = null;
vi.mock('@revealui/db', async (importOriginal) => {
  const original = await importOriginal<typeof import('@revealui/db')>();
  return {
    ...original,
    getClient: vi.fn(() => {
      if (!activeDb) throw new Error('test db not ready');
      return activeDb.drizzle;
    }),
  };
});

let mockedPayload: LicensePayload | null = null;
vi.mock('@revealui/core/license', async (importOriginal) => {
  const original = await importOriginal<typeof import('@revealui/core/license')>();
  return { ...original, getLicensePayload: vi.fn(() => mockedPayload) };
});

import {
  entitlementMiddleware,
  getEntitlementsFromContext,
} from '../../middleware/entitlements.js';
import { queryBillingStatusForLicense } from '../billing-status.js';
import {
  FORGE_ACCOUNT_PREFIX,
  forgeAccountIdForCustomer,
  isForgeSyncActive,
  startForgeEntitlementSync,
  syncForgeEntitlement,
  syncForgeEntitlementAtBoot,
  syncForgeEntitlementSafe,
} from '../forge-entitlement-sync.js';

const FORGE_ENV = { REVEALUI_DEPLOYMENT_MODE: 'forge' };
const NOW = new Date('2026-12-08T12:00:00Z');

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** Structure-only JWT: the sync binds the stored key by jti and never trusts its signature. */
function fakeKey(claims: Record<string, unknown>): string {
  return `${b64url({ alg: 'EdDSA', typ: 'JWT' })}.${b64url(claims)}.sig`;
}

function ownerEditionPayload(overrides: Partial<LicensePayload> = {}): LicensePayload {
  return {
    tier: 'max',
    customerId: 'cust_owner_edition',
    jti: 'jti-owner-1',
    maxSites: 15,
    maxUsers: 100,
    perpetual: true,
    iat: 1_780_000_000,
    ...overrides,
  };
}

function keyFor(payload: LicensePayload): string {
  return fakeKey({ ...payload });
}

describe('syncForgeEntitlement', () => {
  let testDb: TestDb;
  let db: Database;
  const mode = getConfiguredStripeMode();

  beforeEach(async () => {
    testDb = await createTestDb();
    activeDb = testDb;
    db = testDb.drizzle as unknown as Database;
  });

  afterEach(async () => {
    activeDb = null;
    await testDb.close();
  });

  async function setSuperAdmin(userId: string) {
    await testDb.drizzle
      .update(users)
      .set({ _json: { roles: ['super-admin'] } })
      .where(eq(users.id, userId));
  }

  async function counts() {
    const [a, m, l, e] = await Promise.all([
      testDb.drizzle.select().from(accounts),
      testDb.drizzle.select().from(accountMemberships),
      testDb.drizzle.select().from(licenses),
      testDb.drizzle.select().from(accountEntitlements),
    ]);
    return {
      accounts: a.length,
      memberships: m.length,
      licenses: l.length,
      entitlements: e.length,
    };
  }

  describe('guards', () => {
    it('hosted mode never runs and writes nothing', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      const result = await syncForgeEntitlement({
        db,
        env: { REVEALUI_DEPLOYMENT_MODE: 'hosted' },
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'not_forge_mode' });
      expect(await counts()).toEqual({ accounts: 0, memberships: 0, licenses: 0, entitlements: 0 });
    });

    it('unset mode never runs and writes nothing', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      const result = await syncForgeEntitlement({
        db,
        env: {},
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'not_forge_mode' });
      expect(await counts()).toEqual({ accounts: 0, memberships: 0, licenses: 0, entitlements: 0 });
    });

    it('an unrecognized mode value is treated as unset', async () => {
      const payload = ownerEditionPayload();
      const result = await syncForgeEntitlement({
        db,
        env: { REVEALUI_DEPLOYMENT_MODE: 'Forge-ish' },
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'not_forge_mode' });
    });

    it('a key whose jti differs from the verified payload writes nothing', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      const foreign = keyFor(ownerEditionPayload({ jti: 'jti-someone-else' }));
      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: foreign,
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'key_mismatch' });
      expect(await counts()).toEqual({ accounts: 0, memberships: 0, licenses: 0, entitlements: 0 });
    });

    it('an undecodable key writes nothing', async () => {
      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: ownerEditionPayload(),
        licenseKey: 'not-a-jwt',
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'key_mismatch' });
      expect(await counts()).toEqual({ accounts: 0, memberships: 0, licenses: 0, entitlements: 0 });
    });

    it('no configured key writes nothing', async () => {
      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: ownerEditionPayload(),
        licenseKey: null,
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'key_not_configured' });
      expect(await counts()).toEqual({ accounts: 0, memberships: 0, licenses: 0, entitlements: 0 });
    });

    it('never overwrites an entitlement written by another source', async () => {
      const payload = ownerEditionPayload();
      const accountId = forgeAccountIdForCustomer(payload.customerId);
      await testDb.drizzle
        .insert(accounts)
        .values({ id: accountId, name: 'x', slug: accountId, status: 'active' });
      await testDb.drizzle.insert(accountEntitlements).values({
        accountId,
        planId: 'pro',
        tier: 'pro',
        status: 'active',
        mode,
        source: 'stripe',
        limits: { maxSites: 5 },
      });

      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'foreign_entitlement' });
      const [row] = await testDb.drizzle.select().from(accountEntitlements);
      expect(row?.tier).toBe('pro');
      expect(row?.source).toBe('stripe');
      expect(row?.limits).toEqual({ maxSites: 5 });
      expect((await counts()).licenses).toBe(0);
    });
  });

  describe('Owner Edition key (max, perpetual, 15 sites)', () => {
    it('writes account, licenses row, grant entitlement with the key caps, and memberships', async () => {
      const admin = await seedTestUser(testDb.drizzle, { email: 'admin@example.com' });
      await setSuperAdmin(admin.id);
      const member = await seedTestUser(testDb.drizzle, { email: 'member@example.com' });
      const inactive = await seedTestUser(testDb.drizzle, { status: 'suspended' });

      const payload = ownerEditionPayload();
      const key = keyFor(payload);
      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: key,
        now: NOW,
      });

      const accountId = forgeAccountIdForCustomer(payload.customerId);
      expect(accountId.startsWith(FORGE_ACCOUNT_PREFIX)).toBe(true);
      expect(result).toEqual({
        status: 'synced',
        accountId,
        tier: 'max',
        entitlementStatus: 'active',
        wrote: true,
        membershipsAdded: 2,
      });

      const [account] = await testDb.drizzle.select().from(accounts);
      expect(account?.id).toBe(accountId);
      expect(account?.status).toBe('active');

      const [license] = await testDb.drizzle.select().from(licenses);
      expect(license).toMatchObject({
        customerId: payload.customerId,
        tier: 'max',
        status: 'active',
        perpetual: true,
        mode,
        licenseKey: key,
        userId: null,
        subscriptionId: null,
      });
      expect(license?.expiresAt).toBeNull();

      const [entitlement] = await testDb.drizzle.select().from(accountEntitlements);
      expect(entitlement).toMatchObject({
        accountId,
        tier: 'max',
        planId: 'max',
        status: 'active',
        source: 'grant',
        mode,
        meteringStatus: 'active',
      });
      expect(entitlement?.limits).toEqual({
        maxRootDomains: 15,
        maxSubdomains: null,
        maxPages: null,
        maxAgentTasks: Number.MAX_SAFE_INTEGER,
      });

      const memberships = await testDb.drizzle.select().from(accountMemberships);
      const byUser = new Map(memberships.map((row) => [row.userId, row]));
      expect(byUser.get(admin.id)?.role).toBe('admin');
      expect(byUser.get(member.id)?.role).toBe('member');
      expect(byUser.has(inactive.id)).toBe(false);
      expect(memberships.every((row) => row.status === 'active' && row.role !== 'owner')).toBe(
        true,
      );
    });

    it('is idempotent: a second run changes nothing', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      const options = {
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      };
      await syncForgeEntitlement(options);
      const before = {
        counts: await counts(),
        license: await testDb.drizzle.select().from(licenses),
        entitlement: await testDb.drizzle.select().from(accountEntitlements),
      };

      const second = await syncForgeEntitlement({
        ...options,
        now: new Date(NOW.getTime() + 60_000),
      });
      expect(second).toMatchObject({ status: 'synced', wrote: false, membershipsAdded: 0 });
      expect(await counts()).toEqual(before.counts);
      expect(await testDb.drizzle.select().from(licenses)).toEqual(before.license);
      expect(await testDb.drizzle.select().from(accountEntitlements)).toEqual(before.entitlement);
    });

    it('picks up a user created after the first run, and leaves a revoked membership alone', async () => {
      const first = await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      const options = { db, env: FORGE_ENV, payload, licenseKey: keyFor(payload), now: NOW };
      await syncForgeEntitlement(options);

      await testDb.drizzle
        .update(accountMemberships)
        .set({ status: 'revoked' })
        .where(eq(accountMemberships.userId, first.id));
      const later = await seedTestUser(testDb.drizzle);

      const result = await syncForgeEntitlement(options);
      expect(result).toMatchObject({ status: 'synced', membershipsAdded: 1 });
      const rows = await testDb.drizzle.select().from(accountMemberships);
      expect(rows.find((row) => row.userId === first.id)?.status).toBe('revoked');
      expect(rows.find((row) => row.userId === later.id)?.status).toBe('active');
    });

    it('end to end: the real middleware resolves Max and the real status query finds the row', async () => {
      const user = await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });

      const app = new Hono<{ Variables: { user?: { id: string }; entitlements?: unknown } }>();
      app.use('*', async (c, next) => {
        c.set('user', { id: user.id });
        await next();
      });
      app.use('*', entitlementMiddleware());
      app.get('/e', (c) => c.json(getEntitlementsFromContext(c)));
      const res = await app.request('/e');
      const body = (await res.json()) as {
        tier: string;
        accountId: string;
        membershipRole: string;
        subscriptionStatus: string;
        features: Record<string, boolean>;
        limits: Record<string, number>;
      };
      expect(body.tier).toBe('max');
      expect(body.accountId).toBe(forgeAccountIdForCustomer(payload.customerId));
      expect(body.membershipRole).toBe('member');
      expect(body.subscriptionStatus).toBe('active');
      expect(Object.values(body.features).some(Boolean)).toBe(true);
      expect(body.limits).toEqual({
        maxRootDomains: 15,
        maxSubdomains: null,
        maxPages: null,
        maxAgentTasks: Number.MAX_SAFE_INTEGER,
      });

      expect(await queryBillingStatusForLicense(db, payload)).toBe('active');
    });

    it('a super-admin stays on Max: the platform-operator grant does not lift the install to Enterprise', async () => {
      const admin = await seedTestUser(testDb.drizzle, { email: 'owner@example.com' });
      await setSuperAdmin(admin.id);
      const payload = ownerEditionPayload();
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });

      const app = new Hono<{ Variables: { user?: unknown; entitlements?: unknown } }>();
      app.use('*', async (c, next) => {
        c.set('user', { id: admin.id, _json: { roles: ['super-admin'] } });
        await next();
      });
      app.use('*', entitlementMiddleware());
      app.get('/e', (c) => c.json(getEntitlementsFromContext(c)));
      const res = await app.request('/e');
      const body = (await res.json()) as { tier: string; limits: Record<string, number> };
      expect(body.tier).toBe('max');
      expect(body.limits.maxAgentTasks).toBe(Number.MAX_SAFE_INTEGER);

      const [row] = await testDb.drizzle.select().from(accountEntitlements);
      expect(row?.tier).toBe('max');
    });
  });

  describe('tier, expiry, replacement, removal', () => {
    it('a pro key with no site or user claims uses the pro defaults', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload({
        tier: 'pro',
        maxSites: undefined,
        maxUsers: undefined,
        perpetual: false,
        exp: Math.floor(NOW.getTime() / 1000) + 86_400,
        jti: 'jti-pro',
      });
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      const [entitlement] = await testDb.drizzle.select().from(accountEntitlements);
      expect(entitlement?.tier).toBe('pro');
      expect(entitlement?.limits).toEqual({
        maxRootDomains: 1,
        maxSubdomains: null,
        maxPages: null,
        maxAgentTasks: Number.MAX_SAFE_INTEGER,
      });
      const [license] = await testDb.drizzle.select().from(licenses);
      expect(license?.perpetual).toBe(false);
      expect(license?.expiresAt?.getTime()).toBe(payload.exp! * 1000);
    });

    it('an expired key is recorded as expired and the middleware falls back to free', async () => {
      const user = await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload({
        perpetual: false,
        exp: Math.floor(NOW.getTime() / 1000) - 60,
        jti: 'jti-expired',
      });
      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      expect(result).toMatchObject({ status: 'synced', entitlementStatus: 'expired' });
      const [license] = await testDb.drizzle.select().from(licenses);
      expect(license?.status).toBe('expired');

      const app = new Hono<{ Variables: { user?: { id: string }; entitlements?: unknown } }>();
      app.use('*', async (c, next) => {
        c.set('user', { id: user.id });
        await next();
      });
      app.use('*', entitlementMiddleware());
      app.get('/e', (c) => c.json(getEntitlementsFromContext(c)));
      const body = (await (await app.request('/e')).json()) as { tier: string };
      expect(body.tier).toBe('free');
    });

    it('a replaced key (same customer) updates the row in place; no second active row', async () => {
      await seedTestUser(testDb.drizzle);
      const first = ownerEditionPayload({ jti: 'jti-first' });
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: first,
        licenseKey: keyFor(first),
        now: NOW,
      });
      const second = ownerEditionPayload({
        jti: 'jti-second',
        tier: 'enterprise',
        maxSites: undefined,
      });
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: second,
        licenseKey: keyFor(second),
        now: NOW,
      });

      const rows = await testDb.drizzle.select().from(licenses);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.tier).toBe('enterprise');
      expect(rows[0]?.licenseKey).toBe(keyFor(second));
      expect(await queryBillingStatusForLicense(db, second)).toBe('active');
      const [entitlement] = await testDb.drizzle.select().from(accountEntitlements);
      expect(entitlement?.tier).toBe('enterprise');
    });

    it('a key for a different customer expires the previous account and drops its active memberships', async () => {
      const user = await seedTestUser(testDb.drizzle);
      const first = ownerEditionPayload();
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: first,
        licenseKey: keyFor(first),
        now: NOW,
      });
      const other = ownerEditionPayload({ customerId: 'cust_other', jti: 'jti-other' });
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: other,
        licenseKey: keyFor(other),
        now: NOW,
      });

      const oldId = forgeAccountIdForCustomer(first.customerId);
      const newId = forgeAccountIdForCustomer(other.customerId);
      const entitlements = await testDb.drizzle.select().from(accountEntitlements);
      expect(entitlements.find((row) => row.accountId === oldId)?.status).toBe('expired');
      expect(entitlements.find((row) => row.accountId === newId)?.status).toBe('active');
      const memberships = await testDb.drizzle.select().from(accountMemberships);
      // The old account's active memberships are dropped so users resolve to the new account.
      expect(
        memberships.find((row) => row.accountId === oldId && row.userId === user.id),
      ).toBeUndefined();
      expect(
        memberships.find((row) => row.accountId === newId && row.userId === user.id)?.status,
      ).toBe('active');
    });

    it('with no verified license in forge mode, the synced entitlement is expired and stays expired', async () => {
      const user = await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });

      const result = await syncForgeEntitlement({ db, env: FORGE_ENV, payload: null, now: NOW });
      expect(result).toEqual({ status: 'retired', accounts: 1 });
      const [entitlement] = await testDb.drizzle.select().from(accountEntitlements);
      expect(entitlement?.status).toBe('expired');
      const [membership] = await testDb.drizzle
        .select()
        .from(accountMemberships)
        .where(eq(accountMemberships.userId, user.id));
      // A lapse expires the entitlement only; memberships are left in place so renewal restores access.
      expect(membership?.status).toBe('active');

      const again = await syncForgeEntitlement({ db, env: FORGE_ENV, payload: null, now: NOW });
      expect(again).toEqual({ status: 'retired', accounts: 0 });
    });

    it('retiring never touches an account this module did not create', async () => {
      await testDb.drizzle
        .insert(accounts)
        .values({ id: 'acct_hosted', name: 'Hosted', slug: 'hosted', status: 'active' });
      await testDb.drizzle.insert(accountEntitlements).values({
        accountId: 'acct_hosted',
        planId: 'pro',
        tier: 'pro',
        status: 'active',
        mode,
        source: 'stripe',
      });
      const result = await syncForgeEntitlement({ db, env: FORGE_ENV, payload: null, now: NOW });
      expect(result).toEqual({ status: 'retired', accounts: 0 });
      const [row] = await testDb.drizzle.select().from(accountEntitlements);
      expect(row?.status).toBe('active');
    });
  });

  describe('access returns after a lapse or a swap (C2)', () => {
    async function tierOf(userId: string, isAdmin = false): Promise<string> {
      const app = new Hono<{ Variables: { user?: unknown; entitlements?: unknown } }>();
      app.use('*', async (c, next) => {
        c.set('user', { id: userId, ...(isAdmin ? { _json: { roles: ['super-admin'] } } : {}) });
        await next();
      });
      app.use('*', entitlementMiddleware());
      app.get('/e', (c) => c.json(getEntitlementsFromContext(c)));
      return ((await (await app.request('/e')).json()) as { tier: string }).tier;
    }

    async function roleOf(userId: string, accountId: string) {
      const [row] = await testDb.drizzle
        .select()
        .from(accountMemberships)
        .where(
          and(eq(accountMemberships.userId, userId), eq(accountMemberships.accountId, accountId)),
        );
      return row ? `${row.role}:${row.status}` : null;
    }

    async function seedTeam() {
      const admin = await seedTestUser(testDb.drizzle, { email: 'admin@example.com' });
      await setSuperAdmin(admin.id);
      const member = await seedTestUser(testDb.drizzle, { email: 'member@example.com' });
      return { admin, member };
    }

    const run = (payload: LicensePayload | null) =>
      syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: payload ? keyFor(payload) : undefined,
        now: NOW,
      });

    it('lapse then renewal (same customer): everyone is back on Max with the same roles', async () => {
      const { admin, member } = await seedTeam();
      const first = ownerEditionPayload({ jti: 'jti-1' });
      await run(first);
      const accountId = forgeAccountIdForCustomer(first.customerId);
      expect(await tierOf(member.id)).toBe('max');

      await run(null); // lapsed past grace
      expect(await tierOf(member.id)).toBe('free');
      expect(await tierOf(admin.id, true)).toBe('free');

      const result = await run(ownerEditionPayload({ jti: 'jti-2' })); // renewal
      expect(result).toMatchObject({ status: 'synced', entitlementStatus: 'active', wrote: true });
      expect(await tierOf(member.id)).toBe('max');
      expect(await tierOf(admin.id, true)).toBe('max');
      expect(await roleOf(admin.id, accountId)).toBe('admin:active');
      expect(await roleOf(member.id, accountId)).toBe('member:active');
      const [license] = await testDb.drizzle.select().from(licenses);
      expect(license?.status).toBe('active');
    });

    it('an expired key followed by a renewed key restores access', async () => {
      const { member } = await seedTeam();
      const exp = Math.floor(NOW.getTime() / 1000);
      await run(ownerEditionPayload({ jti: 'jti-old', perpetual: false, exp: exp - 10 }));
      expect(await tierOf(member.id)).toBe('free');
      await run(ownerEditionPayload({ jti: 'jti-new', perpetual: false, exp: exp + 86_400 }));
      expect(await tierOf(member.id)).toBe('max');
    });

    it('swap A to B to A: memberships come back to the right roles, not left at zero', async () => {
      const { admin, member } = await seedTeam();
      const a = ownerEditionPayload({ jti: 'jti-a' });
      const b = ownerEditionPayload({ customerId: 'cust_b', jti: 'jti-b', tier: 'pro' });
      const idA = forgeAccountIdForCustomer(a.customerId);
      const idB = forgeAccountIdForCustomer(b.customerId);

      await run(a);
      await run(b);
      expect(await tierOf(member.id)).toBe('pro');
      expect(await roleOf(member.id, idA)).toBeNull();
      expect(await roleOf(member.id, idB)).toBe('member:active');

      const back = await run(ownerEditionPayload({ jti: 'jti-a-2' }));
      expect(back).toMatchObject({ status: 'synced', membershipsAdded: 2 });
      expect(await tierOf(member.id)).toBe('max');
      expect(await tierOf(admin.id, true)).toBe('max');
      expect(await roleOf(admin.id, idA)).toBe('admin:active');
      expect(await roleOf(member.id, idA)).toBe('member:active');
      expect(await roleOf(member.id, idB)).toBeNull();
      const entitlements = await testDb.drizzle.select().from(accountEntitlements);
      expect(entitlements.find((row) => row.accountId === idB)?.status).toBe('expired');
    });

    it('a manual revoke is respected through lapse, renewal and swap A to B to A', async () => {
      const { admin, member } = await seedTeam();
      const a = ownerEditionPayload({ jti: 'jti-a' });
      const b = ownerEditionPayload({ customerId: 'cust_b', jti: 'jti-b' });
      const idA = forgeAccountIdForCustomer(a.customerId);
      await run(a);

      // The operator revokes one member by hand.
      await testDb.drizzle
        .update(accountMemberships)
        .set({ status: 'revoked' })
        .where(
          and(eq(accountMemberships.userId, member.id), eq(accountMemberships.accountId, idA)),
        );
      expect(await tierOf(member.id)).toBe('free');

      await run(null);
      await run(ownerEditionPayload({ jti: 'jti-a-2' }));
      expect(await roleOf(member.id, idA)).toBe('member:revoked');
      expect(await tierOf(member.id)).toBe('free');
      expect(await tierOf(admin.id, true)).toBe('max');

      await run(b);
      await run(ownerEditionPayload({ jti: 'jti-a-3' }));
      expect(await roleOf(member.id, idA)).toBe('member:revoked');
      expect(await tierOf(member.id)).toBe('free');
      expect(await roleOf(admin.id, idA)).toBe('admin:active');
      expect(await tierOf(admin.id, true)).toBe('max');
    });
  });

  describe('logs never carry the license key or the customer id (C1)', () => {
    const SECRET_CUSTOMER = 'cust_SECRET_customer_id_424242';
    let captured: unknown[][] = [];

    function capture() {
      captured = [];
      const sink = (...args: unknown[]) => {
        captured.push(args);
      };
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation(sink);
      }
      for (const method of ['info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(logger, method).mockImplementation(sink as never);
      }
    }

    function everythingLogged(): string {
      return JSON.stringify(captured, (_k, v) =>
        v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v,
      );
    }

    /** A bogus tier violates licenses_tier_check; the driver error text carries the query parameters. */
    function failingPayload() {
      return ownerEditionPayload({
        customerId: SECRET_CUSTOMER,
        tier: 'bogus' as unknown as LicensePayload['tier'],
        jti: 'jti-SECRET-jti',
      });
    }

    beforeEach(() => {
      capture();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      mockedPayload = null;
    });

    it('sanity: the raw driver error really does contain the key and customer id', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = failingPayload();
      const key = keyFor(payload);
      let message = '';
      try {
        await syncForgeEntitlement({ db, env: FORGE_ENV, payload, licenseKey: key, now: NOW });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain(SECRET_CUSTOMER);
      expect(message).toContain(key);
    });

    it('syncForgeEntitlementSafe logs a fixed message with name and code only', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = failingPayload();
      const key = keyFor(payload);
      await syncForgeEntitlementSafe({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: key,
        now: NOW,
      });
      const out = everythingLogged();
      expect(out).toContain('[forge-entitlement-sync] failed (non-fatal)');
      expect(out).toContain('errorName');
      expect(out).not.toContain(key);
      expect(out).not.toContain(key.split('.')[1] ?? 'x');
      expect(out).not.toContain('SECRETSIG');
      expect(out).not.toContain('sig');
      expect(out).not.toContain(SECRET_CUSTOMER);
      expect(out).not.toContain('jti-SECRET-jti');
      expect(out).not.toContain('Failed query');
      expect(out).not.toContain('params');
    });

    it('a thrown error whose message holds the secrets logs name and code only', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload({ customerId: SECRET_CUSTOMER });
      const key = keyFor(payload);
      const failing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'insert') {
            return () => {
              const err = new Error(`Failed query: insert ... params: ${key},${SECRET_CUSTOMER}`);
              (err as { cause?: unknown }).cause = { code: '23505', detail: SECRET_CUSTOMER };
              throw err;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as Database;
      await syncForgeEntitlementSafe({
        db: failing,
        env: FORGE_ENV,
        payload,
        licenseKey: key,
        now: NOW,
      });
      const out = everythingLogged();
      expect(out).toContain('23505');
      expect(out).not.toContain(key);
      expect(out).not.toContain(SECRET_CUSTOMER);
      expect(out).not.toContain('Failed query');
    });

    it('the interval path (repeating every 60s) logs no secret on a failing database', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = failingPayload();
      const key = keyFor(payload);
      mockedPayload = payload;
      let tick: (() => void) | undefined;
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
        tick = fn;
        return { unref: () => undefined } as unknown as ReturnType<typeof setInterval>;
      }) as never);
      startForgeEntitlementSync({ ...FORGE_ENV, REVEALUI_LICENSE_KEY: key });
      expect(tick).toBeDefined();
      tick?.();
      await vi.waitFor(() => expect(everythingLogged()).toContain('failed (non-fatal)'));
      await vi.waitFor(() => expect(isForgeSyncActive()).toBe(false));
      const out = everythingLogged();
      expect(out).not.toContain(key);
      expect(out).not.toContain(SECRET_CUSTOMER);
      expect(out).not.toContain('Failed query');
    });

    it('the boot path logs no secret on a failing database', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = failingPayload();
      const key = keyFor(payload);
      await syncForgeEntitlementAtBoot({ db, env: FORGE_ENV, payload, licenseKey: key, now: NOW });
      const out = everythingLogged();
      expect(out).toContain('failed (non-fatal)');
      expect(out).not.toContain(key);
      expect(out).not.toContain(SECRET_CUSTOMER);
    });

    it('the info and warn lines of a healthy run carry no key and no customer id', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload({ customerId: SECRET_CUSTOMER });
      const key = keyFor(payload);
      await syncForgeEntitlement({ db, env: FORGE_ENV, payload, licenseKey: key, now: NOW });
      // Foreign-source skip path logs a warning too.
      const other = ownerEditionPayload({ customerId: 'cust_foreign', jti: 'jti-f' });
      const otherId = forgeAccountIdForCustomer(other.customerId);
      await testDb.drizzle
        .insert(accounts)
        .values({ id: otherId, name: 'x', slug: otherId, status: 'active' });
      await testDb.drizzle.insert(accountEntitlements).values({
        accountId: otherId,
        planId: 'pro',
        tier: 'pro',
        status: 'active',
        mode,
        source: 'stripe',
      });
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload: other,
        licenseKey: keyFor(other),
        now: NOW,
      });
      await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(ownerEditionPayload({ jti: 'wrong' })),
        now: NOW,
      });
      const out = everythingLogged();
      expect(out).toContain('[forge-entitlement-sync]');
      expect(out).not.toContain(key);
      expect(out).not.toContain(SECRET_CUSTOMER);
    });
  });

  describe('serialization, bounded boot, foreign source in the other mode (C3)', () => {
    it('three concurrent runs leave exactly one licenses row', async () => {
      await seedTestUser(testDb.drizzle);
      const payload = ownerEditionPayload();
      const options = { db, env: FORGE_ENV, payload, licenseKey: keyFor(payload), now: NOW };
      const results = await Promise.all([
        syncForgeEntitlement(options),
        syncForgeEntitlement(options),
        syncForgeEntitlement(options),
      ]);
      expect(results.every((r) => r.status === 'synced')).toBe(true);
      expect(await testDb.drizzle.select().from(licenses)).toHaveLength(1);
      expect(await testDb.drizzle.select().from(accountEntitlements)).toHaveLength(1);
      expect(await testDb.drizzle.select().from(accountMemberships)).toHaveLength(1);
      expect(results.filter((r) => r.status === 'synced' && r.wrote)).toHaveLength(1);
    });

    function hangingDb() {
      let rejectRun: (reason: Error) => void = () => undefined;
      const hang = new Promise<never>((_resolve, reject) => {
        rejectRun = reject;
      });
      const stuck = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'select') {
            return () => ({ from: () => ({ where: () => ({ limit: () => hang }) }) });
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as Database;
      return { stuck, release: () => rejectRun(new Error('released')) };
    }

    it('the interval skips a tick while a run is pending', async () => {
      const payload = ownerEditionPayload();
      const { stuck, release } = hangingDb();
      const pending = syncForgeEntitlement({
        db: stuck,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      const outcome = pending.then(
        () => 'ok',
        () => 'rejected',
      );
      expect(isForgeSyncActive()).toBe(true);

      let tick: (() => void) | undefined;
      vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
        tick = fn;
        return { unref: () => undefined } as unknown as ReturnType<typeof setInterval>;
      }) as never);
      mockedPayload = payload;
      const stop = startForgeEntitlementSync(FORGE_ENV);
      tick?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // The skipped tick wrote nothing: the only run is the stuck one.
      expect(await testDb.drizzle.select().from(accounts)).toHaveLength(0);

      release();
      expect(await outcome).toBe('rejected');
      await vi.waitFor(() => expect(isForgeSyncActive()).toBe(false));
      stop();
      vi.restoreAllMocks();
      mockedPayload = null;
    });

    it('the boot wait is bounded: a hung database does not stall boot', async () => {
      const payload = ownerEditionPayload();
      const { stuck, release } = hangingDb();
      const started = Date.now();
      await syncForgeEntitlementAtBoot(
        { db: stuck, env: FORGE_ENV, payload, licenseKey: keyFor(payload), now: NOW },
        50,
      );
      expect(Date.now() - started).toBeLessThan(5_000);
      release();
      await vi.waitFor(() => expect(isForgeSyncActive()).toBe(false));
    });

    it('the boot call is a no-op outside forge mode', async () => {
      const payload = ownerEditionPayload();
      await syncForgeEntitlementAtBoot(
        { db, env: { REVEALUI_DEPLOYMENT_MODE: 'hosted' }, payload, licenseKey: keyFor(payload) },
        50,
      );
      expect(await counts()).toEqual({ accounts: 0, memberships: 0, licenses: 0, entitlements: 0 });
    });

    it('never overwrites a foreign-source entitlement row even when it sits in the other billing mode', async () => {
      const payload = ownerEditionPayload();
      const accountId = forgeAccountIdForCustomer(payload.customerId);
      const otherMode = mode === 'live' ? 'test' : 'live';
      await testDb.drizzle
        .insert(accounts)
        .values({ id: accountId, name: 'x', slug: accountId, status: 'active' });
      await testDb.drizzle.insert(accountEntitlements).values({
        accountId,
        planId: 'pro',
        tier: 'pro',
        status: 'active',
        mode: otherMode,
        source: 'stripe',
        limits: { maxSites: 5 },
      });
      const result = await syncForgeEntitlement({
        db,
        env: FORGE_ENV,
        payload,
        licenseKey: keyFor(payload),
        now: NOW,
      });
      expect(result).toEqual({ status: 'skipped', reason: 'foreign_entitlement' });
      const [row] = await testDb.drizzle.select().from(accountEntitlements);
      expect(row).toMatchObject({ tier: 'pro', source: 'stripe', mode: otherMode });
      expect((await counts()).licenses).toBe(0);
    });
  });

  describe('startForgeEntitlementSync', () => {
    it('is a no-op outside explicit forge mode', () => {
      vi.useFakeTimers();
      try {
        const spy = vi.spyOn(globalThis, 'setInterval');
        const stopHosted = startForgeEntitlementSync({ REVEALUI_DEPLOYMENT_MODE: 'hosted' });
        const stopUnset = startForgeEntitlementSync({});
        expect(spy).not.toHaveBeenCalled();
        stopHosted();
        stopUnset();
        const stopForge = startForgeEntitlementSync(FORGE_ENV);
        expect(spy).toHaveBeenCalledTimes(1);
        stopForge();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
