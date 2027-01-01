/**
 * User Route Tests (T-05)
 *
 * Covers role escalation prevention, self-deletion guard,
 * sensitive field stripping, and auth enforcement for all
 * user management endpoints.
 */

import { audit } from '@revealui/core/security';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const { mockUserQueries, mockSiteQueries } = vi.hoisted(() => ({
  mockUserQueries: {
    getAllUsers: vi.fn(),
    countUsers: vi.fn(),
    getUserById: vi.fn(),
    updateUser: vi.fn(),
    deleteUser: vi.fn(),
    isUserInManagedAccounts: vi.fn(),
    hasActiveAccountAdminMembership: vi.fn(),
    revokeUserSessions: vi.fn(),
    revokeCredentialsAfterEmailChange: vi.fn(),
  },
  mockSiteQueries: { getSiteContentActor: vi.fn() },
}));

vi.mock('@revealui/db/queries/users', () => mockUserQueries);
vi.mock('@revealui/db/queries/sites', () => mockSiteQueries);

const OPERATOR_ACTOR = {
  id: 'admin-1',
  role: 'owner',
  emailVerified: true,
  _json: { roles: ['super-admin'] },
};

beforeEach(() => {
  process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
  mockUserQueries.isUserInManagedAccounts.mockReset().mockResolvedValue(false);
  mockUserQueries.hasActiveAccountAdminMembership.mockReset().mockResolvedValue(false);
  mockUserQueries.revokeUserSessions.mockReset().mockResolvedValue(undefined);
  mockUserQueries.revokeCredentialsAfterEmailChange.mockReset().mockResolvedValue(undefined);
  mockSiteQueries.getSiteContentActor
    .mockReset()
    .mockImplementation(async (_db: unknown, id: string) => {
      if (id === 'admin-1') return OPERATOR_ACTOR;
      return null;
    });
});

afterEach(() => {
  delete process.env.REVEALUI_DEPLOYMENT_MODE;
});

// ─── Import under test ───────────────────────────────────────────────────────

import usersApp from '../content/users.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface UserCtx {
  id: string;
  role: string;
  email?: string;
  _json?: { roles: string[] };
}

const ADMIN: UserCtx = {
  id: 'admin-1',
  role: 'owner',
  email: 'admin@test.com',
  _json: { roles: ['super-admin'] },
};
const CUSTOMER_ADMIN: UserCtx = {
  id: 'cust-admin-1',
  role: 'admin',
  email: 'customer@tenant.com',
};
const USER_A: UserCtx = { id: 'user-a', role: 'user' };

function createApp(
  user: UserCtx | null = ADMIN,
  db: unknown = {},
  session: { id?: string } | null = null,
) {
  const app = new Hono<{
    Variables: { user: UserCtx | undefined; db: unknown; session?: { id?: string } | null };
  }>();
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
    if (session) c.set('session', session);
    c.set('db', db);
    await next();
  });
  app.route('/', usersApp);
  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    return c.json({ error: 'Internal server error' }, 500);
  });
  return app;
}

function makeUser(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'user-a',
    name: 'Alice',
    email: 'alice@example.com',
    avatarUrl: null,
    type: 'user',
    role: 'user',
    status: 'active',
    emailVerified: true,
    mfaEnabled: false,
    stripeCustomerId: null,
    createdAt: new Date('2025-01-01'),
    updatedAt: new Date('2025-01-01'),
    lastActiveAt: null,
    // Sensitive fields that should NEVER appear in responses
    password: '$2b$12$hashed_password_value',
    mfaSecret: 'JBSWY3DPEHPK3PXP',
    mfaBackupCodes: '["code1","code2"]',
    emailVerificationToken: 'verify-token-abc',
    ...overrides,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('GET /users  -  list (admin-only)', () => {
  beforeEach(() => {
    mockUserQueries.getAllUsers.mockReset();
    mockUserQueries.countUsers.mockReset();
    mockUserQueries.getUserById.mockReset();
    mockUserQueries.updateUser.mockReset();
    mockUserQueries.deleteUser.mockReset();
  });

  it('returns 401 for unauthenticated request', async () => {
    const app = createApp(null);
    const res = await app.request('/users');
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-admin user', async () => {
    const app = createApp(USER_A);
    const res = await app.request('/users');
    expect(res.status).toBe(403);
  });

  it('returns 200 with paginated users for admin', async () => {
    mockUserQueries.getAllUsers.mockResolvedValue([makeUser()]);
    mockUserQueries.countUsers.mockResolvedValue(1);

    const app = createApp(ADMIN);
    const res = await app.request('/users');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totalDocs).toBe(1);
    expect(body.docs).toHaveLength(1);
  });

  it('never includes sensitive fields in list response', async () => {
    mockUserQueries.getAllUsers.mockResolvedValue([makeUser()]);
    mockUserQueries.countUsers.mockResolvedValue(1);

    const app = createApp(ADMIN);
    const res = await app.request('/users');
    const body = await res.json();
    const user = body.docs[0];

    expect(user.password).toBeUndefined();
    expect(user.mfaSecret).toBeUndefined();
    expect(user.mfaBackupCodes).toBeUndefined();
    expect(user.emailVerificationToken).toBeUndefined();
  });
});

describe('GET /users/:id  -  get single user', () => {
  beforeEach(() => {
    mockUserQueries.getAllUsers.mockReset();
    mockUserQueries.countUsers.mockReset();
    mockUserQueries.getUserById.mockReset();
    mockUserQueries.updateUser.mockReset();
    mockUserQueries.deleteUser.mockReset();
  });

  it('returns 401 for unauthenticated request', async () => {
    const app = createApp(null);
    const res = await app.request('/users/user-a');
    expect(res.status).toBe(401);
  });

  it('returns 403 when non-admin accesses another user', async () => {
    const app = createApp(USER_A);
    const res = await app.request('/users/user-b');
    expect(res.status).toBe(403);
    expect(mockSiteQueries.getSiteContentActor).toHaveBeenCalledWith(expect.any(Object), USER_A.id);
    expect(mockUserQueries.getUserById).not.toHaveBeenCalled();
  });

  it('allows a verified canonical platform operator with viewer role to look up a buyer', async () => {
    const operator = { ...USER_A, role: 'viewer' };
    mockSiteQueries.getSiteContentActor.mockResolvedValue(
      makeUser({
        id: operator.id,
        role: 'viewer',
        emailVerified: true,
        _json: { roles: ['super-admin'] },
      }),
    );
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-b' }));

    const res = await createApp(operator).request('/users/user-b');
    expect(res.status).toBe(200);
    expect(mockSiteQueries.getSiteContentActor).toHaveBeenCalledWith(
      expect.any(Object),
      operator.id,
    );
    expect(mockUserQueries.getUserById).toHaveBeenCalledWith(expect.any(Object), 'user-b');
    const { data } = await res.json();
    expect(data.id).toBe('user-b');
    expect(data.password).toBeUndefined();
    expect(data.mfaSecret).toBeUndefined();
    expect(data.emailVerificationToken).toBeUndefined();
  });

  it('denies a forged operator claim when the canonical actor has no platform authority', async () => {
    const claimedOperator = {
      ...USER_A,
      role: 'viewer',
      _json: { roles: ['super-admin'] },
    };
    mockSiteQueries.getSiteContentActor.mockResolvedValue(
      makeUser({ id: USER_A.id, role: 'viewer', _json: { roles: ['viewer'] } }),
    );

    const res = await createApp(claimedOperator).request('/users/user-b');
    expect(res.status).toBe(403);
    expect(mockSiteQueries.getSiteContentActor).toHaveBeenCalledWith(expect.any(Object), USER_A.id);
    expect(mockUserQueries.getUserById).not.toHaveBeenCalled();
  });

  it('denies a stale operator session when the canonical actor is no longer active', async () => {
    const staleOperator = {
      ...USER_A,
      role: 'viewer',
      _json: { roles: ['super-admin'] },
    };
    mockSiteQueries.getSiteContentActor.mockResolvedValue(null);

    const res = await createApp(staleOperator).request('/users/user-b');
    expect(res.status).toBe(403);
    expect(mockSiteQueries.getSiteContentActor).toHaveBeenCalledWith(expect.any(Object), USER_A.id);
    expect(mockUserQueries.getUserById).not.toHaveBeenCalled();
  });

  it('allows non-admin to view own profile', async () => {
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-a' }));

    const app = createApp(USER_A);
    const res = await app.request('/users/user-a');
    expect(res.status).toBe(200);
  });

  it('allows verified platform operator to view any user', async () => {
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-b' }));

    const app = createApp(ADMIN);
    const res = await app.request('/users/user-b');
    expect(res.status).toBe(200);
  });

  it('denies hosted customer admin viewing a user outside managed accounts', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(false);

    const app = createApp(CUSTOMER_ADMIN);
    const res = await app.request('/users/user-b');
    expect(res.status).toBe(403);
    expect(mockUserQueries.getUserById).not.toHaveBeenCalled();
  });

  it('allows hosted customer admin viewing a member of a managed account', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(true);
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-b' }));

    const app = createApp(CUSTOMER_ADMIN);
    const res = await app.request('/users/user-b');
    expect(res.status).toBe(200);
  });

  it('returns 404 for non-existent user', async () => {
    mockUserQueries.getUserById.mockResolvedValue(null);

    const app = createApp(ADMIN);
    const res = await app.request('/users/nonexistent');
    expect(res.status).toBe(404);
  });

  it('never includes sensitive fields in response', async () => {
    mockUserQueries.getUserById.mockResolvedValue(makeUser());

    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a');
    const body = await res.json();

    expect(body.data.password).toBeUndefined();
    expect(body.data.mfaSecret).toBeUndefined();
    expect(body.data.mfaBackupCodes).toBeUndefined();
    expect(body.data.emailVerificationToken).toBeUndefined();
  });
});

describe('PATCH /users/:id  -  role escalation prevention', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    logSpy = vi.spyOn(audit, 'log');
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-a' }));
    mockUserQueries.updateUser.mockResolvedValue(makeUser({ id: 'user-a' }));
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it('returns 401 for unauthenticated request', async () => {
    const app = createApp(null);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 403 when non-admin tries to change own role', async () => {
    const app = createApp(USER_A);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain('admin');
  });

  it('returns 403 when non-admin tries to change own status', async () => {
    const app = createApp(USER_A);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(res.status).toBe(403);
  });

  it('returns 403 when non-admin tries to change another user', async () => {
    const app = createApp(USER_A);
    const res = await app.request('/users/user-b', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hacked' }),
    });
    expect(res.status).toBe(403);
  });

  it('allows admin to change user role', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser({ role: 'admin' }));

    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(res.status).toBe(200);
  });

  it('writes exactly one role audit row with the old and new roles', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser({ role: 'editor' }));
    const tx = { marker: 'tx' };
    const app = createApp(ADMIN, {
      transaction: async (fn: (connection: unknown) => Promise<unknown>) => fn(tx),
    });
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-request-id': 'req-role-1',
        'x-forwarded-for': '203.0.113.9',
      },
      body: JSON.stringify({ role: 'editor' }),
    });

    expect(res.status).toBe(200);
    const roleAudits = logSpy.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === 'role.assign',
    );
    expect(roleAudits).toHaveLength(1);
    const event = roleAudits[0]?.[0] as {
      actor: { id: string; ip?: string };
      resource: { id: string };
      result?: string;
      changes: { before: { role: string }; after: { role: string } };
      metadata: { oldRole: string; newRole: string; requestId?: string };
    };
    expect(event.result).toBe('success');
    expect(event.actor.id).toBe('admin-1');
    expect(event.actor.ip).toBe('203.0.113.9');
    expect(event.resource.id).toBe('user-a');
    expect(event.changes).toEqual({ before: { role: 'user' }, after: { role: 'editor' } });
    expect(event.metadata.oldRole).toBe('user');
    expect(event.metadata.newRole).toBe('editor');
    expect(event.metadata.requestId).toBe('req-role-1');
    expect(roleAudits[0]?.[1]).toEqual({ db: tx });
    expect(mockUserQueries.updateUser).toHaveBeenCalledOnce();
    expect(mockUserQueries.updateUser.mock.calls[0]?.[0]).toBe(tx);
  });

  it('returns a generic audit failure and hides driver text', async () => {
    const driver = new Error('function generate_series(integer, unknown) does not exist');
    logSpy.mockRejectedValueOnce(driver);
    const { logger } = await import('@revealui/core/observability/logger');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Audit write failed' });
    expect(JSON.stringify(body)).not.toContain('generate_series');
    expect(JSON.stringify(body)).not.toContain('does not exist');
    expect(mockUserQueries.updateUser).not.toHaveBeenCalled();
    const logged = errorSpy.mock.calls[0]?.[1];
    expect(logged).toBeInstanceOf(Error);
    expect((logged as Error).message).toContain('generate_series');
    errorSpy.mockRestore();
  });

  it('records a failure outcome and leaves the role unchanged when the update fails', async () => {
    const role = 'viewer';
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-a', role }));
    mockUserQueries.updateUser.mockImplementation(async () => {
      throw new Error('update failed');
    });
    const app = createApp(ADMIN, {
      transaction: () => {
        throw new Error('No transactions support in neon-http driver');
      },
    });

    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor' }),
    });

    expect(res.status).toBe(500);
    const results = logSpy.mock.calls
      .filter((call) => (call[0] as { type?: string }).type === 'role.assign')
      .map((call) => (call[0] as { result?: string }).result);
    expect(results).toEqual(['pending', 'failure']);
    expect(results).not.toContain('success');
    expect(role).toBe('viewer');
    expect(mockUserQueries.updateUser).toHaveBeenCalledOnce();
  });

  it('does not write a role audit row for a non-role PATCH', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser({ name: 'New Name' }));

    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(200);
    const roleAudits = logSpy.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === 'role.assign',
    );
    expect(roleAudits).toHaveLength(0);
  });

  it('does not write a role audit row when the submitted role is unchanged', async () => {
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-a', role: 'viewer' }));
    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'viewer', name: 'Still Alice' }),
    });

    expect(res.status).toBe(200);
    const roleAudits = logSpy.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === 'role.assign',
    );
    expect(roleAudits).toHaveLength(0);
    expect(mockUserQueries.updateUser).toHaveBeenCalledOnce();
  });

  it('rejects a role that is not one of the existing roles', async () => {
    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'superuser' }),
    });

    expect(res.status).toBe(400);
    expect(mockUserQueries.updateUser).not.toHaveBeenCalled();
    const roleAudits = logSpy.mock.calls.filter(
      (call) => (call[0] as { type?: string }).type === 'role.assign',
    );
    expect(roleAudits).toHaveLength(0);
  });

  it('allows non-admin to update own name', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser({ name: 'New Name' }));

    const app = createApp(USER_A);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' }),
    });
    expect(res.status).toBe(200);
  });

  it('strips sensitive fields from PATCH body (password)', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser());

    const app = createApp(ADMIN);
    await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'OK', password: 'hacked123' }),
    });

    // updateUser should NOT receive the password field
    const passedData = mockUserQueries.updateUser.mock.calls[0]?.[2];
    expect(passedData).not.toHaveProperty('password');
  });

  it('strips sensitive fields from PATCH body (mfaSecret)', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser());

    const app = createApp(ADMIN);
    await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'OK', mfaSecret: 'evil-secret' }),
    });

    const passedData = mockUserQueries.updateUser.mock.calls[0]?.[2];
    expect(passedData).not.toHaveProperty('mfaSecret');
  });

  it('never includes sensitive fields in PATCH response', async () => {
    mockUserQueries.updateUser.mockResolvedValue(makeUser());

    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Updated' }),
    });
    const body = await res.json();

    expect(body.data.password).toBeUndefined();
    expect(body.data.mfaSecret).toBeUndefined();
    expect(body.data.mfaBackupCodes).toBeUndefined();
    expect(body.data.emailVerificationToken).toBeUndefined();
  });
});

describe('DELETE /users/:id  -  self-deletion prevention', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-a' }));
    mockUserQueries.deleteUser.mockResolvedValue(undefined);
  });

  it('returns 401 for unauthenticated request', async () => {
    const app = createApp(null);
    const res = await app.request('/users/user-a', { method: 'DELETE' });
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-admin', async () => {
    const app = createApp(USER_A);
    const res = await app.request('/users/user-b', { method: 'DELETE' });
    expect(res.status).toBe(403);
  });

  it('returns 400 when admin tries to delete themselves', async () => {
    const app = createApp(ADMIN);
    const res = await app.request('/users/admin-1', { method: 'DELETE' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('Cannot delete your own account');
  });

  it('allows admin to delete another user', async () => {
    const app = createApp(ADMIN);
    const res = await app.request('/users/user-a', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(mockUserQueries.deleteUser).toHaveBeenCalledWith({}, 'user-a');
  });

  it('returns 404 when deleting non-existent user', async () => {
    mockUserQueries.getUserById.mockResolvedValue(null);

    const app = createApp(ADMIN);
    const res = await app.request('/users/nonexistent', { method: 'DELETE' });
    expect(res.status).toBe(404);
  });
});

describe('hosted account scoping, protected rows, email change, and forge mode', () => {
  beforeEach(() => {
    mockUserQueries.getAllUsers.mockResolvedValue([]);
    mockUserQueries.countUsers.mockResolvedValue(0);
  });

  it('scopes GET /users to managedByUserId for hosted customer admins', async () => {
    const app = createApp(CUSTOMER_ADMIN);
    const res = await app.request('/users');
    expect(res.status).toBe(200);
    expect(mockUserQueries.getAllUsers).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ managedByUserId: CUSTOMER_ADMIN.id }),
    );
    expect(mockUserQueries.countUsers).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ managedByUserId: CUSTOMER_ADMIN.id }),
    );
  });

  it('does not lock out verified platform operator with viewer role on GET /users', async () => {
    mockSiteQueries.getSiteContentActor.mockResolvedValueOnce({
      id: 'op-viewer',
      role: 'viewer',
      emailVerified: true,
      _json: { roles: ['super-admin'] },
    });
    const app = createApp({ id: 'op-viewer', role: 'viewer' });
    const res = await app.request('/users');
    expect(res.status).toBe(200);
    const passed = mockUserQueries.getAllUsers.mock.calls[0]?.[1];
    expect(passed?.managedByUserId).toBeUndefined();
  });

  it('blocks hosted customer admin from patching users outside managed accounts', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(false);
    const app = createApp(CUSTOMER_ADMIN);
    const res = await app.request('/users/user-b', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed' }),
    });
    expect(res.status).toBe(403);
    expect(mockUserQueries.updateUser).not.toHaveBeenCalled();
  });

  it('blocks hosted customer admin from modifying owner or operator rows', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(true);
    mockUserQueries.getUserById.mockResolvedValueOnce(makeUser({ id: 'owner-1', role: 'owner' }));
    const app = createApp(CUSTOMER_ADMIN);
    const resOwner = await app.request('/users/owner-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    expect(resOwner.status).toBe(403);

    mockUserQueries.getUserById.mockResolvedValueOnce(
      makeUser({
        id: 'op-1',
        role: 'viewer',
        emailVerified: true,
        _json: { roles: ['super-admin'] },
      }),
    );
    const resOp = await app.request('/users/op-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    expect(resOp.status).toBe(403);
    expect(mockUserQueries.updateUser).not.toHaveBeenCalled();
  });

  it('blocks hosted customer admin from granting owner or admin roles', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(true);
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'member-1', role: 'viewer' }));
    const app = createApp(CUSTOMER_ADMIN);
    for (const targetRole of ['owner', 'admin']) {
      const res = await app.request('/users/member-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: targetRole }),
      });
      expect(res.status).toBe(403);
    }
    expect(mockUserQueries.updateUser).not.toHaveBeenCalled();
  });

  it('blocks hosted customer admin from changing another user email', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(true);
    mockUserQueries.getUserById.mockResolvedValue(
      makeUser({ id: 'member-1', role: 'viewer', email: 'member@tenant.com' }),
    );
    const app = createApp(CUSTOMER_ADMIN);
    const res = await app.request('/users/member-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'other@tenant.com' }),
    });
    expect(res.status).toBe(403);
    expect(mockUserQueries.updateUser).not.toHaveBeenCalled();
  });

  it('allows hosted customer admin to change managed member role to editor', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValue(true);
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'member-1', role: 'viewer' }));
    mockUserQueries.updateUser.mockResolvedValue(makeUser({ id: 'member-1', role: 'editor' }));
    const app = createApp(CUSTOMER_ADMIN);
    const res = await app.request('/users/member-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'editor' }),
    });
    expect(res.status).toBe(200);
  });

  it('resets email verification and revokes other sessions on self email change', async () => {
    mockUserQueries.getUserById.mockResolvedValue(
      makeUser({ id: 'user-a', email: 'alice@example.com', emailVerified: true }),
    );
    mockUserQueries.updateUser.mockResolvedValue(
      makeUser({ id: 'user-a', email: 'alice-new@example.com', emailVerified: false }),
    );
    const app = createApp(USER_A, {}, { id: 'sess-current' });
    const res = await app.request('/users/user-a', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice-new@example.com' }),
    });
    expect(res.status).toBe(200);
    expect(mockUserQueries.updateUser).toHaveBeenCalledWith(
      expect.any(Object),
      'user-a',
      expect.objectContaining({
        email: 'alice-new@example.com',
        emailVerified: false,
        emailVerificationToken: null,
        emailVerificationTokenExpiresAt: null,
      }),
    );
    expect(mockUserQueries.revokeCredentialsAfterEmailChange).toHaveBeenCalledWith(
      expect.any(Object),
      'user-a',
      {
        exceptSessionId: 'sess-current',
      },
    );
  });

  it('blocks hosted customer admin from deleting out-of-account or owner/operator users', async () => {
    mockUserQueries.isUserInManagedAccounts.mockResolvedValueOnce(false);
    const app = createApp(CUSTOMER_ADMIN);
    const resOutside = await app.request('/users/user-b', { method: 'DELETE' });
    expect(resOutside.status).toBe(403);

    mockUserQueries.isUserInManagedAccounts.mockResolvedValueOnce(true);
    mockUserQueries.getUserById.mockResolvedValueOnce(makeUser({ id: 'owner-1', role: 'owner' }));
    const resOwner = await app.request('/users/owner-1', { method: 'DELETE' });
    expect(resOwner.status).toBe(403);
    expect(mockUserQueries.deleteUser).not.toHaveBeenCalled();
  });

  it('keeps platform-wide admin behavior in forge mode', async () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
    mockUserQueries.getUserById.mockResolvedValue(makeUser({ id: 'user-b' }));
    const app = createApp({ id: 'forge-owner', role: 'owner' });

    const listRes = await app.request('/users');
    expect(listRes.status).toBe(200);
    const passed = mockUserQueries.getAllUsers.mock.calls[0]?.[1];
    expect(passed?.managedByUserId).toBeUndefined();

    const getRes = await app.request('/users/user-b');
    expect(getRes.status).toBe(200);
  });
});

describe('admin role variations', () => {
  beforeEach(() => {
    mockUserQueries.getAllUsers.mockResolvedValue([]);
    mockUserQueries.countUsers.mockResolvedValue(0);
  });

  for (const role of ['admin', 'super-admin', 'owner']) {
    it(`grants admin access for role: ${role}`, async () => {
      const app = createApp({ id: 'admin-x', role });
      const res = await app.request('/users');
      expect(res.status).toBe(200);
    });
  }

  it('denies access for non-admin roles', async () => {
    for (const role of ['user', 'viewer', 'editor', 'guest', '']) {
      const app = createApp({ id: 'user-x', role });
      const res = await app.request('/users');
      expect(res.status).toBe(403);
    }
  });
});
