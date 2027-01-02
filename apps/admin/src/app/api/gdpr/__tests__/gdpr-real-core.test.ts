// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { createRevealUIInstance } from '@revealui/core';
import type { DatabaseAdapter, RevealConfig, RevealUIInstance } from '@revealui/core/types';
import { conversations } from '@revealui/db/schema/agents';
import { appLogs } from '@revealui/db/schema/app-logs';
import { errorEvents } from '@revealui/db/schema/error-events';
import { orders } from '@revealui/db/schema/products';
import { users } from '@revealui/db/schema/users';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversations } from '@/lib/collections/Conversations';
import { Orders } from '@/lib/collections/Orders';
import Subscriptions from '@/lib/collections/Subscriptions';
import Users from '@/lib/collections/Users';
import { createTypedCollectionStorage } from '@/lib/db/typedCollectionStorage';
import { subscriptions } from '../../../../../../../packages/db/src/schema/cms-collections';

const state = vi.hoisted(() => ({
  session: null as null | Record<string, unknown>,
  instance: null as unknown,
  database: null as unknown,
  getInstance: vi.fn(),
}));

vi.mock('@revealui/auth/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/auth/server')>()),
  getSession: async () => state.session,
}));
vi.mock('@revealui/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/db/client')>()),
  getRestClient: () => state.database,
  getClient: () => state.database,
  withReadOnlyRepeatableRead: async (callback: (executor: unknown) => Promise<unknown>) =>
    callback(state.database),
}));
vi.mock('@revealui/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/db')>()),
  getClient: () => state.database,
}));
vi.mock('@revealui/db/queries/users', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/db/queries/users')>()),
  withUserDomainCleanupAdmission: async (
    _db: unknown,
    _userId: string,
    erase: () => Promise<unknown>,
  ) => erase(),
}));
vi.mock('@/lib/middleware/rate-limit', () => ({
  withRateLimit: (handler: unknown) => handler,
}));
vi.mock('@/lib/utils/gdpr-audit', () => ({
  writeGDPRAuditEntry: async () => undefined,
}));
vi.mock('@/lib/utils/revealui-singleton', () => ({
  getRevealUIInstance: async () => {
    state.getInstance();
    return state.instance;
  },
}));

const client = new PGlite();
const database = drizzle(client);
const tables = [users, conversations, orders, subscriptions, appLogs, errorEvents];
const queries: string[] = [];

function signIn(id: string, mfa: { enabled?: boolean; verified?: boolean } = {}) {
  state.session = {
    user: {
      id,
      email: `${id}@example.invalid`,
      role: 'user',
      mfaEnabled: mfa.enabled ?? true,
    },
    session: { metadata: { mfaVerified: mfa.verified ?? true } },
  };
}

function request(action: 'export' | 'delete') {
  return new NextRequest(`http://localhost/api/gdpr/${action}?userId=user-b`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: 'user-b' }),
  });
}

async function callExport() {
  const { POST } = await import('../export/route');
  return POST(request('export'));
}

async function callDelete() {
  const { POST } = await import('../delete/route');
  return POST(request('delete'));
}

async function snapshot() {
  const result: Record<string, string[]> = {};
  for (const table of tables) {
    const name = getTableName(table);
    const rows = await client.query<{ id: string }>(`SELECT id FROM "${name}" ORDER BY id`);
    result[name] = rows.rows.map((row) => row.id);
  }
  return result;
}

const initial = {
  users: ['user-a', 'user-b'],
  conversations: ['conversation-a', 'conversation-a2', 'conversation-b'],
  orders: ['order-a', 'order-b'],
  subscriptions: ['subscription-a', 'subscription-b'],
  app_logs: ['log-a', 'log-b'],
  error_events: ['error-a', 'error-b'],
};

beforeAll(async () => {
  state.database = database;
  for (const table of tables) {
    const columns = Object.values(getTableColumns(table)).map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    await client.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(', ')})`);
  }
});

afterAll(async () => {
  await client.close();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  vi.stubEnv('POSTGRES_URL', 'postgresql://synthetic.invalid/test');
  vi.stubEnv('STRIPE_SECRET_KEY', '');
  vi.stubEnv('SENTRY_AUTH_TOKEN', '');
  state.getInstance.mockClear();
  queries.length = 0;
  const names = tables.map((table) => `"${getTableName(table)}"`).join(', ');
  await client.exec(`TRUNCATE ${names}`);
  await client.exec(
    [
      "INSERT INTO users (id, email) VALUES ('user-a', 'user-a@example.invalid'), ('user-b', 'user-b@example.invalid');",
      "INSERT INTO conversations (id, version, user_id, agent_id, title, status, created_at, updated_at) VALUES ('conversation-a', 1, 'user-a', 'agent-a', 'Owned', 'active', '2026-01-01', '2026-01-02'), ('conversation-a2', 1, 'user-a', 'agent-a', 'Archived', 'archived', '2026-01-01', '2026-01-03'), ('conversation-b', 1, 'user-b', 'agent-b', 'Private', 'ended', '2026-01-01', '2026-01-04');",
      "INSERT INTO orders (id, customer_id, status, total_in_cents, currency, items, created_at, updated_at) VALUES ('order-a', 'user-a', 'confirmed', 1250, 'usd', '[]', '2026-01-01', '2026-01-02'), ('order-b', 'user-b', 'confirmed', 2500, 'usd', '[]', '2026-01-01', '2026-01-03');",
      "INSERT INTO subscriptions (id, user_id, quantity) VALUES ('subscription-a', 'user-a', 1), ('subscription-b', 'user-b', 1);",
      "INSERT INTO app_logs (id, user_id) VALUES ('log-a', 'user-a'), ('log-b', 'user-b');",
      "INSERT INTO error_events (id, user_id) VALUES ('error-a', 'user-a'), ('error-b', 'user-b');",
    ].join('\n'),
  );

  const adapter = {
    query: async (sql: string, values?: unknown[]) => {
      queries.push(sql);
      const result = await client.query(sql, values);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    },
    connect: async () => undefined,
    disconnect: async () => undefined,
    collectionStorage: createTypedCollectionStorage(),
  } as unknown as DatabaseAdapter;

  const instance: RevealUIInstance = await createRevealUIInstance({
    collections: [Conversations, Orders, Subscriptions, Users],
    db: adapter,
  } as unknown as RevealConfig);
  state.instance = instance;
  signIn('user-a');
});

describe('GDPR routes with real core operations and collection access rules', () => {
  it('keeps direct local API calls without a request subject to collection access rules', async () => {
    const instance = state.instance as RevealUIInstance;
    for (const collection of ['conversations', 'orders', 'subscriptions']) {
      const result = await instance.find({ collection });
      expect(result.docs).toEqual([]);
    }
    for (const [collection, id] of [
      ['conversations', 'conversation-a'] as const,
      ['orders', 'order-a'] as const,
      ['subscriptions', 'subscription-a'] as const,
      ['users', 'user-a'] as const,
    ]) {
      await expect(instance.delete({ collection, id })).rejects.toThrow('Access denied');
    }
    expect(await snapshot()).toEqual(initial);
  });

  it('exports only the authenticated subject rows', async () => {
    const response = await callExport();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.user.id).toBe('user-a');
    expect(body.data.conversations.map((doc: { id: string }) => doc.id).sort()).toEqual([
      'conversation-a',
      'conversation-a2',
    ]);
    expect(body.data.orders.map((doc: { id: string }) => doc.id)).toEqual(['order-a']);
    expect(body.data.subscriptions.map((doc: { id: string }) => doc.id)).toEqual([
      'subscription-a',
    ]);
    expect(await snapshot()).toEqual(initial);

    signIn('user-b');
    const other = await callExport();
    const otherBody = await other.json();
    expect(other.status).toBe(200);
    expect(otherBody.data.conversations.map((doc: { id: string }) => doc.id)).toEqual([
      'conversation-b',
    ]);
    expect(otherBody.data.orders.map((doc: { id: string }) => doc.id)).toEqual(['order-b']);
    expect(otherBody.data.subscriptions.map((doc: { id: string }) => doc.id)).toEqual([
      'subscription-b',
    ]);
  });

  it('deletes the subject rows and user while preserving another user', async () => {
    const response = await callDelete();
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.success).toBe(true);
    expect(body.cascadeSummary).toEqual([
      { collection: 'conversations', deleted: 2 },
      { collection: 'orders', deleted: 1 },
      { collection: 'subscriptions', deleted: 1 },
    ]);
    expect(await snapshot()).toEqual({
      users: ['user-b'],
      conversations: ['conversation-b'],
      orders: ['order-b'],
      subscriptions: ['subscription-b'],
      app_logs: ['log-b'],
      error_events: ['error-b'],
    });
  });

  it('exports and deletes nothing without a session', async () => {
    state.session = null;
    const exported = await callExport();
    const deleted = await callDelete();
    expect(exported.status).toBe(401);
    expect(deleted.status).toBe(401);
    expect(state.getInstance).not.toHaveBeenCalled();
    expect(queries).toEqual([]);
    expect(await snapshot()).toEqual(initial);
  });

  it.each([
    { enabled: false, verified: false },
    { enabled: true, verified: false },
  ])('deletes nothing when MFA is not satisfied: %o', async (mfa) => {
    signIn('user-a', mfa);
    const response = await callDelete();
    expect(response.status).toBe(403);
    expect(state.getInstance).not.toHaveBeenCalled();
    expect(queries).toEqual([]);
    expect(await snapshot()).toEqual(initial);
  });
});
