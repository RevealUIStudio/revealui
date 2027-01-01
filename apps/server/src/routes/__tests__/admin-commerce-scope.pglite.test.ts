/**
 * PGlite integration tests for account-scoped products and orders routes and
 * the Stripe customer.updated email sync cleanup.
 */

import type { Database } from '@revealui/db/client';
import {
  accountMemberships,
  accounts,
  orders,
  passwordResetTokens,
  products,
  sessions,
  userDevices,
  users,
} from '@revealui/db/schema';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockConstructEvent } = vi.hoisted(() => ({ mockConstructEvent: vi.fn() }));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(
    class {
      webhooks = { constructEventAsync: mockConstructEvent };
    } as unknown as (...args: unknown[]) => unknown,
  ),
}));

vi.mock('@revealui/services', () => ({
  protectedStripe: {
    webhooks: { constructEventAsync: mockConstructEvent },
  },
}));

let webhookDb: TestDb | undefined;

vi.mock('@revealui/db', async () => {
  const actual = await vi.importActual<typeof import('@revealui/db')>('@revealui/db');
  return {
    ...actual,
    getClient: () => webhookDb?.drizzle,
  };
});

import * as userQueries from '@revealui/db/queries/users';
import contentApp from '../content/index.js';
import webhooksRoute from '../webhooks.js';

interface SessionUser {
  id: string;
  role: string;
  email?: string;
  emailVerified?: boolean;
  _json?: unknown;
}

function createApp(db: Database, user: SessionUser | null) {
  const app = new Hono<{ Variables: { user: SessionUser; db: Database } }>();
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
    c.set('db', db);
    await next();
  });
  app.route('/', contentApp);
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    return c.json({ error: 'Internal server error' }, 500);
  });
  return app;
}

const OPERATOR: SessionUser = {
  id: 'op-1',
  role: 'owner',
  emailVerified: true,
  _json: { roles: ['super-admin'] },
};
const CUST_A: SessionUser = { id: 'cust-a', role: 'admin', emailVerified: true };
const MEMBER_A1: SessionUser = { id: 'member-a1', role: 'viewer', emailVerified: true };
const CUST_B: SessionUser = { id: 'cust-b', role: 'admin', emailVerified: true };

let testDb: TestDb | undefined;

async function seedFixture(db: TestDb) {
  await db.drizzle.insert(users).values([
    {
      id: 'op-1',
      name: 'Platform Operator',
      email: 'operator@revealui.com',
      role: 'owner',
      emailVerified: true,
      _json: { roles: ['super-admin'] },
    },
    {
      id: 'cust-a',
      name: 'Customer A Owner',
      email: 'owner-a@example.com',
      role: 'admin',
      emailVerified: true,
    },
    {
      id: 'member-a1',
      name: 'Member A1',
      email: 'member-a1@example.com',
      role: 'viewer',
      emailVerified: true,
    },
    {
      id: 'cust-b',
      name: 'Customer B Owner',
      email: 'owner-b@example.com',
      role: 'admin',
      emailVerified: true,
    },
    {
      id: 'member-b1',
      name: 'Member B1',
      email: 'member-b1@example.com',
      role: 'viewer',
      emailVerified: true,
    },
  ]);
  await db.drizzle.insert(accounts).values([
    { id: 'acct-a', name: 'Account A', slug: 'acct-a' },
    { id: 'acct-b', name: 'Account B', slug: 'acct-b' },
  ]);
  await db.drizzle.insert(accountMemberships).values([
    { id: 'm-a-owner', accountId: 'acct-a', userId: 'cust-a', role: 'owner', status: 'active' },
    { id: 'm-a-1', accountId: 'acct-a', userId: 'member-a1', role: 'member', status: 'active' },
    { id: 'm-b-owner', accountId: 'acct-b', userId: 'cust-b', role: 'owner', status: 'active' },
    { id: 'm-b-1', accountId: 'acct-b', userId: 'member-b1', role: 'member', status: 'active' },
  ]);
  await db.drizzle.insert(products).values([
    { id: 'prod-a-draft', title: 'A draft', slug: 'a-draft', ownerId: 'cust-a', status: 'draft' },
    {
      id: 'prod-a1-draft',
      title: 'A1 draft',
      slug: 'a1-draft',
      ownerId: 'member-a1',
      status: 'draft',
    },
    { id: 'prod-b-draft', title: 'B draft', slug: 'b-draft', ownerId: 'cust-b', status: 'draft' },
    {
      id: 'prod-b-pub',
      title: 'B published',
      slug: 'b-pub',
      ownerId: 'cust-b',
      status: 'published',
    },
  ]);
  await db.drizzle.insert(orders).values([
    {
      id: 'order-a',
      customerId: 'cust-a',
      status: 'pending',
      totalInCents: 1000,
      stripePaymentIntentId: 'pi_a',
      shippingAddress: { line1: '1 A Street' },
    },
    {
      id: 'order-a1',
      customerId: 'member-a1',
      status: 'pending',
      totalInCents: 2000,
      stripePaymentIntentId: 'pi_a1',
      shippingAddress: { line1: '2 A Street' },
    },
    {
      id: 'order-b',
      customerId: 'cust-b',
      status: 'pending',
      totalInCents: 3000,
      stripePaymentIntentId: 'pi_b',
      shippingAddress: { line1: '1 B Street' },
    },
    {
      id: 'order-b1',
      customerId: 'member-b1',
      status: 'pending',
      totalInCents: 4000,
      stripePaymentIntentId: 'pi_b1',
      shippingAddress: { line1: '2 B Street' },
    },
  ]);
}

function ids(body: { data: Array<{ id: string }> }): string[] {
  return body.data.map((row) => row.id).sort();
}

const patchJson = (body: Record<string, unknown>) => ({
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

afterEach(async () => {
  delete process.env.REVEALUI_DEPLOYMENT_MODE;
  if (testDb) {
    await testDb.close();
    testDb = undefined;
  }
  if (webhookDb) {
    await webhookDb.close();
    webhookDb = undefined;
  }
});

describe('Products and orders scoping (PGlite)', () => {
  it('scopes hosted orders to the caller and their account members', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const custA = createApp(db, CUST_A);
    expect(ids(await (await custA.request('/orders?limit=50')).json())).toEqual([
      'order-a',
      'order-a1',
    ]);
    expect((await custA.request('/orders/order-a1')).status).toBe(200);
    expect((await custA.request('/orders/order-b')).status).toBe(403);
    expect((await custA.request('/orders/order-b1')).status).toBe(403);
    expect((await custA.request('/orders/order-a1', patchJson({ status: 'shipped' }))).status).toBe(
      200,
    );
    expect((await custA.request('/orders/order-b', patchJson({ status: 'shipped' }))).status).toBe(
      403,
    );

    const member = createApp(db, MEMBER_A1);
    expect(ids(await (await member.request('/orders?limit=50')).json())).toEqual(['order-a1']);
    expect((await member.request('/orders/order-a')).status).toBe(403);

    const custB = createApp(db, CUST_B);
    expect(ids(await (await custB.request('/orders?limit=50')).json())).toEqual([
      'order-b',
      'order-b1',
    ]);
    const [orderB] = await testDb.drizzle.select().from(orders).where(eq(orders.id, 'order-b'));
    expect(orderB?.status).toBe('pending');
  });

  it('keeps published storefront products visible and scopes unpublished products and writes', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const anon = createApp(db, null);
    expect(ids(await (await anon.request('/products?limit=50')).json())).toEqual(['prod-b-pub']);
    expect((await anon.request('/products/prod-b-draft')).status).toBe(404);
    expect((await anon.request('/products/prod-b-pub')).status).toBe(200);

    const custA = createApp(db, CUST_A);
    expect(ids(await (await custA.request('/products?limit=50')).json())).toEqual([
      'prod-a-draft',
      'prod-a1-draft',
      'prod-b-pub',
    ]);
    expect(ids(await (await custA.request('/products?limit=50&status=draft')).json())).toEqual([
      'prod-a-draft',
      'prod-a1-draft',
    ]);
    expect(ids(await (await custA.request('/products?limit=50&status=published')).json())).toEqual([
      'prod-b-pub',
    ]);
    expect((await custA.request('/products/prod-b-pub')).status).toBe(200);
    expect((await custA.request('/products/prod-b-draft')).status).toBe(404);
    expect((await custA.request('/products/prod-a1-draft')).status).toBe(200);
    expect(
      (await custA.request('/products/prod-a1-draft', patchJson({ title: 'Edited' }))).status,
    ).toBe(200);
    expect(
      (await custA.request('/products/prod-b-draft', patchJson({ title: 'Edited' }))).status,
    ).toBe(403);
    expect((await custA.request('/products/prod-b-draft', { method: 'DELETE' })).status).toBe(403);

    const member = createApp(db, MEMBER_A1);
    expect(ids(await (await member.request('/products?limit=50&status=draft')).json())).toEqual([
      'prod-a1-draft',
    ]);
    expect((await member.request('/products/prod-a-draft')).status).toBe(404);

    const [prodB] = await testDb.drizzle
      .select()
      .from(products)
      .where(eq(products.id, 'prod-b-draft'));
    expect(prodB?.title).toBe('B draft');
    expect(prodB?.deletedAt).toBeNull();
  });

  it('lets the verified operator see all orders and products on hosted', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const op = createApp(db, OPERATOR);
    expect(ids(await (await op.request('/orders?limit=50')).json())).toEqual([
      'order-a',
      'order-a1',
      'order-b',
      'order-b1',
    ]);
    expect(ids(await (await op.request('/products?limit=50')).json())).toEqual([
      'prod-a-draft',
      'prod-a1-draft',
      'prod-b-draft',
      'prod-b-pub',
    ]);
    expect((await op.request('/orders/order-b', patchJson({ status: 'shipped' }))).status).toBe(
      200,
    );
    expect((await op.request('/products/prod-b-draft')).status).toBe(200);
  });

  it('treats unset deployment mode as hosted', async () => {
    delete process.env.REVEALUI_DEPLOYMENT_MODE;
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const custA = createApp(db, CUST_A);
    expect((await custA.request('/orders/order-b')).status).toBe(403);
    expect(ids(await (await custA.request('/orders?limit=50')).json())).toEqual([
      'order-a',
      'order-a1',
    ]);
  });

  it('preserves install admin authority over all orders and products in forge mode', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const forgeAdmin = createApp(db, CUST_A);
    expect(ids(await (await forgeAdmin.request('/orders?limit=50')).json())).toEqual([
      'order-a',
      'order-a1',
      'order-b',
      'order-b1',
    ]);
    expect((await forgeAdmin.request('/orders/order-b')).status).toBe(200);
    expect(
      (await forgeAdmin.request('/products/prod-b-draft', patchJson({ title: 'Forge' }))).status,
    ).toBe(200);
    expect((await forgeAdmin.request('/products/prod-b-pub', { method: 'DELETE' })).status).toBe(
      200,
    );
  });
});

describe('Stripe customer.updated email sync cleanup (PGlite)', () => {
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
    mockConstructEvent.mockReset();
  });

  async function postCustomerUpdated(customerId: string, email: string | null) {
    const event = {
      id: `evt_${crypto.randomUUID().replace(/-/g, '')}`,
      type: 'customer.updated',
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: { object: { id: customerId, object: 'customer', email } },
    };
    mockConstructEvent.mockResolvedValueOnce(event);
    return webhooksRoute.request('/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=fake' },
      body: JSON.stringify(event),
    });
  }

  it('resets verification, revokes sessions, reset tokens and devices when the email changes', async () => {
    webhookDb = await createTestDb();
    const expiresAt = new Date(Date.now() + 3_600_000);
    await webhookDb.drizzle.insert(users).values([
      {
        id: 'sync-1',
        name: 'Sync One',
        email: 'old@example.com',
        role: 'admin',
        emailVerified: true,
        emailVerificationToken: 'verify-token',
        emailVerificationTokenExpiresAt: expiresAt,
        stripeCustomerId: 'cus_sync',
      },
    ]);
    await webhookDb.drizzle.insert(passwordResetTokens).values({
      id: 'prt-sync',
      userId: 'sync-1',
      tokenHash: 'hash-sync',
      expiresAt,
    });
    await webhookDb.drizzle.insert(userDevices).values({
      id: 'dev-sync',
      deviceId: 'device-sync',
      userId: 'sync-1',
      tokenHash: 'device-hash',
      tokenExpiresAt: expiresAt,
      isActive: true,
    });
    await webhookDb.drizzle.insert(sessions).values({
      id: 'sess-sync',
      userId: 'sync-1',
      tokenHash: 'sess-hash',
      expiresAt,
    });

    const res = await postCustomerUpdated('cus_sync', 'new@example.com');
    expect(res.status).toBe(200);

    const rows = await webhookDb.drizzle.select().from(users);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get('sync-1')?.email).toBe('new@example.com');
    expect(byId.get('sync-1')?.emailVerified).toBe(false);
    expect(byId.get('sync-1')?.emailVerificationToken).toBeNull();
    expect(byId.get('sync-1')?.emailVerificationTokenExpiresAt).toBeNull();

    const [reset] = await webhookDb.drizzle
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.id, 'prt-sync'));
    expect(reset?.usedAt).toBeInstanceOf(Date);
    const [device] = await webhookDb.drizzle
      .select()
      .from(userDevices)
      .where(eq(userDevices.id, 'dev-sync'));
    expect(device?.isActive).toBe(false);
    expect(device?.tokenHash).toBeNull();
    const remaining = await webhookDb.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.userId, 'sync-1'));
    expect(remaining).toEqual([]);
  });

  it('keeps verification and sessions when the synced email is unchanged', async () => {
    webhookDb = await createTestDb();
    const expiresAt = new Date(Date.now() + 3_600_000);
    await webhookDb.drizzle.insert(users).values({
      id: 'sync-same',
      name: 'Sync Same',
      email: 'Same@Example.com',
      role: 'viewer',
      emailVerified: true,
      emailVerificationToken: 'keep-token',
      stripeCustomerId: 'cus_same',
    });
    await webhookDb.drizzle.insert(sessions).values({
      id: 'sess-same',
      userId: 'sync-same',
      tokenHash: 'sess-same-hash',
      expiresAt,
    });

    const res = await postCustomerUpdated('cus_same', ' same@example.com ');
    expect(res.status).toBe(200);

    const [row] = await webhookDb.drizzle.select().from(users).where(eq(users.id, 'sync-same'));
    expect(row?.emailVerified).toBe(true);
    expect(row?.emailVerificationToken).toBe('keep-token');
    const remaining = await webhookDb.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.userId, 'sync-same'));
    expect(remaining.map((sess) => sess.id)).toEqual(['sess-same']);
  });

  it('pages through more than 1000 linked users', async () => {
    webhookDb = await createTestDb();
    const values = Array.from({ length: 1005 }, (_, i) => ({
      id: `bulk-${String(i).padStart(4, '0')}`,
      name: `Bulk ${i}`,
      email: `bulk-${i}@example.com`,
      role: 'viewer',
      emailVerified: true,
      stripeCustomerId: 'cus_bulk',
    }));
    await webhookDb.drizzle.insert(users).values(values);

    const rows = await userQueries.listUsersByStripeCustomerId(
      webhookDb.drizzle as unknown as Database,
      'cus_bulk',
    );
    expect(rows).toHaveLength(1005);
    expect(rows.at(-1)?.id).toBe('bulk-1004');
  });
});
