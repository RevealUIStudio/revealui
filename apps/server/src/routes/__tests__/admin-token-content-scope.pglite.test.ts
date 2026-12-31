/**
 * PGlite integration tests for email-change credential cleanup and
 * account-scoped posts and media routes.
 */

import type { Database } from '@revealui/db/client';
import {
  accountMemberships,
  accounts,
  media,
  passwordResetTokens,
  posts,
  sessions,
  userDevices,
  users,
} from '@revealui/db/schema';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, it } from 'vitest';
import contentApp from '../content/index.js';
import usersApp from '../content/users.js';

interface SessionUser {
  id: string;
  role: string;
  email?: string;
  emailVerified?: boolean;
  _json?: unknown;
}

function createApp(db: Database, user: SessionUser, session?: { id: string }) {
  const app = new Hono<{
    Variables: { user: SessionUser; db: Database; session?: { id: string } };
  }>();
  app.use('*', async (c, next) => {
    c.set('user', user);
    c.set('db', db);
    if (session) c.set('session', session);
    await next();
  });
  app.route('/', usersApp);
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

async function seedFixture(testDb: TestDb) {
  await testDb.drizzle.insert(users).values([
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

  await testDb.drizzle.insert(accounts).values([
    { id: 'acct-a', name: 'Account A', slug: 'acct-a' },
    { id: 'acct-b', name: 'Account B', slug: 'acct-b' },
  ]);

  await testDb.drizzle.insert(accountMemberships).values([
    { id: 'm-a-owner', accountId: 'acct-a', userId: 'cust-a', role: 'owner', status: 'active' },
    { id: 'm-a-1', accountId: 'acct-a', userId: 'member-a1', role: 'member', status: 'active' },
    { id: 'm-b-owner', accountId: 'acct-b', userId: 'cust-b', role: 'owner', status: 'active' },
    { id: 'm-b-1', accountId: 'acct-b', userId: 'member-b1', role: 'member', status: 'active' },
  ]);

  await testDb.drizzle.insert(posts).values([
    { id: 'post-a', title: 'Post A', slug: 'post-a', authorId: 'cust-a', status: 'draft' },
    { id: 'post-a1', title: 'Post A1', slug: 'post-a1', authorId: 'member-a1', status: 'draft' },
    { id: 'post-b', title: 'Post B', slug: 'post-b', authorId: 'cust-b', status: 'draft' },
    { id: 'post-b1', title: 'Post B1', slug: 'post-b1', authorId: 'member-b1', status: 'draft' },
  ]);

  await testDb.drizzle.insert(media).values([
    {
      id: 'media-a',
      filename: 'a.png',
      mimeType: 'image/png',
      url: 'https://media.example.com/a.png',
      uploadedBy: 'cust-a',
    },
    {
      id: 'media-a1',
      filename: 'a1.png',
      mimeType: 'image/png',
      url: 'https://media.example.com/a1.png',
      uploadedBy: 'member-a1',
    },
    {
      id: 'media-b',
      filename: 'b.png',
      mimeType: 'image/png',
      url: 'https://media.example.com/b.png',
      uploadedBy: 'cust-b',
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

describe('Email change credential cleanup and posts/media scoping (PGlite)', () => {
  let testDb: TestDb | undefined;

  afterEach(async () => {
    delete process.env.REVEALUI_DEPLOYMENT_MODE;
    if (testDb) {
      await testDb.close();
      testDb = undefined;
    }
  });

  it('invalidates outstanding password reset tokens and revokes device tokens on email change', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const expiresAt = new Date(Date.now() + 3_600_000);

    await testDb.drizzle.insert(passwordResetTokens).values([
      { id: 'prt-open', userId: 'member-a1', tokenHash: 'hash-open', expiresAt },
      {
        id: 'prt-used',
        userId: 'member-a1',
        tokenHash: 'hash-used',
        expiresAt,
        usedAt: new Date('2026-01-01T00:00:00Z'),
      },
      { id: 'prt-other', userId: 'member-b1', tokenHash: 'hash-other', expiresAt },
    ]);
    await testDb.drizzle.insert(userDevices).values([
      {
        id: 'dev-a1',
        deviceId: 'device-a1',
        userId: 'member-a1',
        tokenHash: 'device-hash-a1',
        tokenExpiresAt: expiresAt,
        isActive: true,
      },
      {
        id: 'dev-b1',
        deviceId: 'device-b1',
        userId: 'member-b1',
        tokenHash: 'device-hash-b1',
        tokenExpiresAt: expiresAt,
        isActive: true,
      },
    ]);
    await testDb.drizzle.insert(sessions).values([
      { id: 'sess-keep', userId: 'member-a1', tokenHash: 'tok-keep', expiresAt },
      { id: 'sess-drop', userId: 'member-a1', tokenHash: 'tok-drop', expiresAt },
    ]);

    const app = createApp(db, MEMBER_A1, { id: 'sess-keep' });
    const res = await app.request(
      '/users/member-a1',
      patchJson({ email: 'member-a1-new@example.com' }),
    );
    expect(res.status).toBe(200);

    const tokens = await testDb.drizzle.select().from(passwordResetTokens);
    const byId = new Map(tokens.map((row) => [row.id, row]));
    expect(byId.get('prt-open')?.usedAt).toBeInstanceOf(Date);
    expect(byId.get('prt-used')?.usedAt?.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(byId.get('prt-other')?.usedAt).toBeNull();

    const devices = await testDb.drizzle.select().from(userDevices);
    const deviceById = new Map(devices.map((row) => [row.id, row]));
    expect(deviceById.get('dev-a1')?.tokenHash).toBeNull();
    expect(deviceById.get('dev-a1')?.isActive).toBe(false);
    expect(deviceById.get('dev-b1')?.tokenHash).toBe('device-hash-b1');
    expect(deviceById.get('dev-b1')?.isActive).toBe(true);

    const remaining = await testDb.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.userId, 'member-a1'));
    expect(remaining.map((s) => s.id)).toEqual(['sess-keep']);
  });

  it('leaves reset and device tokens alone when the email does not change', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const expiresAt = new Date(Date.now() + 3_600_000);
    await testDb.drizzle
      .insert(passwordResetTokens)
      .values({ id: 'prt-open', userId: 'member-a1', tokenHash: 'hash-open', expiresAt });
    await testDb.drizzle.insert(userDevices).values({
      id: 'dev-a1',
      deviceId: 'device-a1',
      userId: 'member-a1',
      tokenHash: 'device-hash-a1',
      tokenExpiresAt: expiresAt,
      isActive: true,
    });

    const app = createApp(db, MEMBER_A1);
    const res = await app.request(
      '/users/member-a1',
      patchJson({ email: 'Member-A1@example.com', name: 'Renamed' }),
    );
    expect(res.status).toBe(200);

    const [token] = await testDb.drizzle.select().from(passwordResetTokens);
    expect(token?.usedAt).toBeNull();
    const [device] = await testDb.drizzle.select().from(userDevices);
    expect(device?.tokenHash).toBe('device-hash-a1');
  });

  it('invalidates tokens when an operator changes another user email', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const expiresAt = new Date(Date.now() + 3_600_000);
    await testDb.drizzle
      .insert(passwordResetTokens)
      .values({ id: 'prt-open', userId: 'cust-b', tokenHash: 'hash-open', expiresAt });
    await testDb.drizzle.insert(userDevices).values({
      id: 'dev-b',
      deviceId: 'device-b',
      userId: 'cust-b',
      tokenHash: 'device-hash-b',
      tokenExpiresAt: expiresAt,
      isActive: true,
    });

    const app = createApp(db, OPERATOR);
    const res = await app.request('/users/cust-b', patchJson({ email: 'owner-b-new@example.com' }));
    expect(res.status).toBe(200);

    const [token] = await testDb.drizzle.select().from(passwordResetTokens);
    expect(token?.usedAt).toBeInstanceOf(Date);
    const [device] = await testDb.drizzle.select().from(userDevices);
    expect(device?.tokenHash).toBeNull();
    expect(device?.isActive).toBe(false);
  });

  it('scopes hosted posts and media to the caller and their account members', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const custA = createApp(db, CUST_A);
    expect(ids(await (await custA.request('/posts?limit=50')).json())).toEqual([
      'post-a',
      'post-a1',
    ]);
    expect(ids(await (await custA.request('/posts?limit=50&authorId=cust-b')).json())).toEqual([]);
    expect(ids(await (await custA.request('/posts?limit=50&authorId=member-a1')).json())).toEqual([
      'post-a1',
    ]);
    expect(ids(await (await custA.request('/media?limit=50')).json())).toEqual([
      'media-a',
      'media-a1',
    ]);

    // Account member posts and media are readable and editable by the account admin
    expect((await custA.request('/posts/post-a1')).status).toBe(200);
    expect((await custA.request('/posts/slug/post-a1')).status).toBe(200);
    expect((await custA.request('/media/media-a1')).status).toBe(200);
    expect((await custA.request('/posts/post-a1', patchJson({ title: 'Edited' }))).status).toBe(
      200,
    );
    expect((await custA.request('/media/media-a1', patchJson({ alt: 'Edited' }))).status).toBe(200);

    // Other account content is denied
    expect((await custA.request('/posts/post-b')).status).toBe(403);
    expect((await custA.request('/posts/slug/post-b')).status).toBe(403);
    expect((await custA.request('/media/media-b')).status).toBe(403);
    expect((await custA.request('/posts/post-b', patchJson({ title: 'Edited' }))).status).toBe(403);
    expect((await custA.request('/media/media-b', patchJson({ alt: 'Edited' }))).status).toBe(403);
    expect((await custA.request('/posts/post-b', { method: 'DELETE' })).status).toBe(403);
    expect((await custA.request('/media/media-b', { method: 'DELETE' })).status).toBe(403);

    // A plain member sees only their own rows
    const member = createApp(db, MEMBER_A1);
    expect(ids(await (await member.request('/posts?limit=50')).json())).toEqual(['post-a1']);
    expect(ids(await (await member.request('/media?limit=50')).json())).toEqual(['media-a1']);
    expect((await member.request('/posts/post-a')).status).toBe(403);

    // The other account admin cannot reach account A content
    const custB = createApp(db, CUST_B);
    expect(ids(await (await custB.request('/posts?limit=50')).json())).toEqual([
      'post-b',
      'post-b1',
    ]);
    expect((await custB.request('/posts/post-a', patchJson({ title: 'Edited' }))).status).toBe(403);

    const [postB] = await testDb.drizzle.select().from(posts).where(eq(posts.id, 'post-b'));
    expect(postB?.title).toBe('Post B');
  });

  it('lets the verified operator see and edit all posts and media on hosted', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const op = createApp(db, OPERATOR);
    expect(ids(await (await op.request('/posts?limit=50')).json())).toEqual([
      'post-a',
      'post-a1',
      'post-b',
      'post-b1',
    ]);
    expect(ids(await (await op.request('/media?limit=50')).json())).toEqual([
      'media-a',
      'media-a1',
      'media-b',
    ]);
    expect((await op.request('/posts/post-b', patchJson({ title: 'Operator edit' }))).status).toBe(
      200,
    );
    expect((await op.request('/media/media-b')).status).toBe(200);

    // An unverified super-admin claim is not an operator
    const unverified = createApp(db, { ...OPERATOR, id: 'cust-a', emailVerified: false });
    expect((await unverified.request('/posts/post-b')).status).toBe(403);
  });

  it('treats unset deployment mode as hosted', async () => {
    delete process.env.REVEALUI_DEPLOYMENT_MODE;
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const custA = createApp(db, CUST_A);
    expect((await custA.request('/posts/post-b')).status).toBe(403);
    expect(ids(await (await custA.request('/media?limit=50')).json())).toEqual([
      'media-a',
      'media-a1',
    ]);
  });

  it('preserves install admin authority over all posts and media in forge mode', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;
    const forgeAdmin = createApp(db, CUST_A);
    expect(ids(await (await forgeAdmin.request('/posts?limit=50')).json())).toEqual([
      'post-a',
      'post-a1',
      'post-b',
      'post-b1',
    ]);
    expect((await forgeAdmin.request('/media/media-b', patchJson({ alt: 'Forge' }))).status).toBe(
      200,
    );
    expect((await forgeAdmin.request('/posts/post-b', { method: 'DELETE' })).status).toBe(200);
  });
});
