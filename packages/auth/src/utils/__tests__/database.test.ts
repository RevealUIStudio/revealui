/**
 * Test database fixture helpers in src/utils/database.ts, run against PGlite.
 *
 * The integration suites that use these helpers need TEST_DATABASE_URL and are
 * skipped when NODE_ENV is test, so without this file the helpers never ran in
 * CI and counted as uncovered.
 */

import { sessions, users } from '@revealui/db/schema';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: TestDb;

vi.mock('@revealui/db/client', () => ({
  getClient: () => testDb.drizzle,
}));

import {
  cleanupTestData,
  createTestDatabaseClient,
  createTestSession,
  createTestUser,
  createTestUserWithPassword,
  createTestUserWithSession,
  getSessionByTokenHash,
  getTestDatabaseUrl,
  getUserByEmail,
} from '../database.js';

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
  vi.unstubAllEnvs();
});

describe('getTestDatabaseUrl', () => {
  it('prefers DATABASE_URL, then POSTGRES_URL, then TEST_DATABASE_URL', () => {
    vi.stubEnv('DATABASE_URL', 'postgres://a');
    vi.stubEnv('POSTGRES_URL', 'postgres://b');
    vi.stubEnv('TEST_DATABASE_URL', 'postgres://c');
    expect(getTestDatabaseUrl()).toBe('postgres://a');
    vi.stubEnv('DATABASE_URL', '');
    expect(getTestDatabaseUrl()).toBe('postgres://b');
    vi.stubEnv('POSTGRES_URL', '');
    expect(getTestDatabaseUrl()).toBe('postgres://c');
  });

  it('throws when no database URL is configured', () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('POSTGRES_URL', '');
    vi.stubEnv('TEST_DATABASE_URL', '');
    expect(() => getTestDatabaseUrl()).toThrow(/Test database URL not found/);
  });

  it('createTestDatabaseClient sets DATABASE_URL and returns the client', () => {
    vi.stubEnv('TEST_DATABASE_URL', 'postgres://fixture');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('POSTGRES_URL', '');
    expect(createTestDatabaseClient()).toBe(testDb.drizzle);
    expect(process.env.DATABASE_URL).toBe('postgres://fixture');
  });
});

describe('fixture helpers', () => {
  it('creates a user with defaults and finds it by email', async () => {
    const user = await createTestUser({});
    expect(user.role).toBe('viewer');
    expect(user.status).toBe('active');
    const found = await getUserByEmail(user.email ?? '');
    expect(found?.id).toBe(user.id);
    expect(await getUserByEmail('nobody@example.com')).toBeNull();
  });

  it('creates a user with overrides', async () => {
    const user = await createTestUser({ name: 'Named', role: 'admin', email: 'named@example.com' });
    expect(user.name).toBe('Named');
    expect(user.role).toBe('admin');
  });

  it('creates sessions with defaults and overrides and finds them by token hash', async () => {
    const user = await createTestUser({});
    const session = await createTestSession(user.id);
    expect(session.userAgent).toBe('test-agent');
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect((await getSessionByTokenHash('test-token-hash'))?.id).toBe(session.id);

    const custom = await createTestSession(user.id, {
      tokenHash: 'custom-hash',
      userAgent: null,
      ipAddress: null,
      persistent: true,
    });
    expect(custom.persistent).toBe(true);
    expect((await getSessionByTokenHash('custom-hash'))?.id).toBe(custom.id);
    expect(await getSessionByTokenHash('missing-hash')).toBeNull();
  });

  it('creates a user with a bcrypt password hash', async () => {
    const user = await createTestUserWithPassword('pw@example.com', 'correct horse', 'PW');
    expect(user.name).toBe('PW');
    expect(user.password).toMatch(/^\$2[aby]\$/);
    const unnamed = await createTestUserWithPassword('pw2@example.com', 'another');
    expect(unnamed.name).toBe('Test User');
  });

  it('creates a user together with a session', async () => {
    const { user, session } = await createTestUserWithSession(
      { email: 'pair@example.com' },
      { tokenHash: 'pair-hash' },
    );
    expect(session.userId).toBe(user.id);
    expect((await getSessionByTokenHash('pair-hash'))?.userId).toBe(user.id);
  });

  it('cleans up sessions and users for the given ids and ignores an empty list', async () => {
    const a = await createTestUser({ email: 'clean-a@example.com' });
    const b = await createTestUser({ email: 'clean-b@example.com' });
    await createTestSession(a.id, { tokenHash: 'clean-a' });
    await createTestSession(b.id, { tokenHash: 'clean-b' });
    await cleanupTestData([]);
    await cleanupTestData([a.id, b.id]);
    expect(await testDb.drizzle.select().from(users).where(eq(users.id, a.id))).toHaveLength(0);
    expect(await testDb.drizzle.select().from(users).where(eq(users.id, b.id))).toHaveLength(0);
    expect(
      await testDb.drizzle.select().from(sessions).where(eq(sessions.userId, a.id)),
    ).toHaveLength(0);
  });
});
