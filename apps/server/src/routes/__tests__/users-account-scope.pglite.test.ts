/**
 * PGlite integration tests for account-scoped user management and bulk export.
 */

import type { Database } from '@revealui/db/client';
import { accountMemberships, accounts, pages, sessions, sites, users } from '@revealui/db/schema';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, it } from 'vitest';
import exportApp from '../content/export.js';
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
  app.route('/', exportApp);
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    return c.json({ error: 'Internal server error' }, 500);
  });
  return app;
}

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

  await testDb.drizzle.insert(sites).values([
    {
      id: 'site-a',
      name: 'Site A',
      slug: 'site-a',
      ownerId: 'cust-a',
      status: 'published',
      visibility: 'private',
    },
    {
      id: 'site-b',
      name: 'Site B',
      slug: 'site-b',
      ownerId: 'cust-b',
      status: 'published',
      visibility: 'private',
    },
  ]);

  await testDb.drizzle.insert(pages).values([
    {
      id: 'page-a',
      siteId: 'site-a',
      title: 'Page A',
      slug: 'page-a',
      path: '/page-a',
      status: 'published',
      createdBy: 'cust-a',
    },
    {
      id: 'page-b',
      siteId: 'site-b',
      title: 'Page B',
      slug: 'page-b',
      path: '/page-b',
      status: 'published',
      createdBy: 'cust-b',
    },
  ]);
}

describe('Account-scoped user management and export (PGlite)', () => {
  let testDb: TestDb | undefined;

  afterEach(async () => {
    delete process.env.REVEALUI_DEPLOYMENT_MODE;
    if (testDb) {
      await testDb.close();
      testDb = undefined;
    }
  });

  it('scopes hosted customer admin to own account members and protects operator and other accounts', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const custAApp = createApp(db, { id: 'cust-a', role: 'admin', emailVerified: true });

    // List only Account A members
    const listRes = await custAApp.request('/users?limit=50');
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    const listedIds = listBody.data.map((u: { id: string }) => u.id).sort();
    expect(listedIds).toEqual(['cust-a', 'member-a1']);
    expect(listBody.totalDocs).toBe(2);

    // Read own account member allowed; other account and operator denied
    expect((await custAApp.request('/users/member-a1')).status).toBe(200);
    expect((await custAApp.request('/users/member-b1')).status).toBe(403);
    expect((await custAApp.request('/users/op-1')).status).toBe(403);

    // Patch other account or operator denied
    expect(
      (
        await custAApp.request('/users/op-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'changed@example.com' }),
        })
      ).status,
    ).toBe(403);

    // Patch own account member: cannot grant admin/owner or change email; can set editor
    expect(
      (
        await custAApp.request('/users/member-a1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'admin' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await custAApp.request('/users/member-a1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'other@example.com' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await custAApp.request('/users/member-a1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'editor' }),
        })
      ).status,
    ).toBe(200);

    // Delete outside account or operator denied; own account member allowed
    expect((await custAApp.request('/users/member-b1', { method: 'DELETE' })).status).toBe(403);
    expect((await custAApp.request('/users/op-1', { method: 'DELETE' })).status).toBe(403);
    expect((await custAApp.request('/users/member-a1', { method: 'DELETE' })).status).toBe(200);

    // Export users denied for customer admin; sites and pages scoped to own account
    expect((await custAApp.request('/export/users')).status).toBe(403);
    const sitesExport = await (await custAApp.request('/export/sites')).json();
    expect(sitesExport.data.map((s: { id: string }) => s.id)).toEqual(['site-a']);
    const pagesExport = await (await custAApp.request('/export/pages')).json();
    expect(pagesExport.data.map((p: { id: string }) => p.id)).toEqual(['page-a']);

    // Verified platform operator is not locked out and sees all users and exports
    const opApp = createApp(db, {
      id: 'op-1',
      role: 'owner',
      emailVerified: true,
      _json: { roles: ['super-admin'] },
    });
    const opList = await (await opApp.request('/users?limit=50')).json();
    expect(opList.totalDocs).toBe(4); // 5 seeded minus soft-deleted member-a1
    const opExportUsers = await opApp.request('/export/users');
    expect(opExportUsers.status).toBe(200);
  });

  it('resets email verification and revokes other sessions on self email change', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const expiresAt = new Date(Date.now() + 3_600_000);
    await testDb.drizzle.insert(sessions).values([
      { id: 'sess-keep', userId: 'member-a1', tokenHash: 'tok-keep', expiresAt },
      { id: 'sess-drop', userId: 'member-a1', tokenHash: 'tok-drop', expiresAt },
    ]);

    const memberApp = createApp(
      db,
      { id: 'member-a1', role: 'viewer', emailVerified: true },
      { id: 'sess-keep' },
    );

    const res = await memberApp.request('/users/member-a1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'member-a1-new@example.com' }),
    });
    expect(res.status).toBe(200);

    const [updated] = await testDb.drizzle.select().from(users).where(eq(users.id, 'member-a1'));
    expect(updated?.email).toBe('member-a1-new@example.com');
    expect(updated?.emailVerified).toBe(false);

    const remainingSessions = await testDb.drizzle
      .select()
      .from(sessions)
      .where(eq(sessions.userId, 'member-a1'));
    expect(remainingSessions.map((s) => s.id)).toEqual(['sess-keep']);
  });

  it('preserves install owner authority in forge mode', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
    testDb = await createTestDb();
    await seedFixture(testDb);
    const db = testDb.drizzle as unknown as Database;

    const forgeAdminApp = createApp(db, { id: 'cust-a', role: 'admin', emailVerified: true });
    const listRes = await forgeAdminApp.request('/users?limit=50');
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.totalDocs).toBe(5);

    const exportRes = await forgeAdminApp.request('/export/users');
    expect(exportRes.status).toBe(200);
  });
});
