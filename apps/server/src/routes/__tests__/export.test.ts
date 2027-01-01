/**
 * Export API Route Tests
 *
 * Covers:
 *   GET /export/:collection  -  Export collection data as JSON or CSV
 *
 * Critical focus: operator vs account scoping, sensitive field stripping, format handling
 */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPostQueries, mockPageQueries, mockSiteQueries, mockUserQueries, mockMediaQueries } =
  vi.hoisted(() => ({
    mockPostQueries: {
      getAllPosts: vi.fn(),
    },
    mockPageQueries: {
      getPages: vi.fn(),
    },
    mockSiteQueries: {
      getAllSites: vi.fn(),
      getSiteContentActor: vi.fn(),
    },
    mockUserQueries: {
      getAllUsers: vi.fn(),
    },
    mockMediaQueries: {
      getAllMedia: vi.fn(),
    },
  }));

vi.mock('@revealui/db/queries/posts', () => mockPostQueries);
vi.mock('@revealui/db/queries/pages', () => mockPageQueries);
vi.mock('@revealui/db/queries/sites', () => mockSiteQueries);
vi.mock('@revealui/db/queries/users', () => mockUserQueries);
vi.mock('@revealui/db/queries/media', () => mockMediaQueries);

import exportApp from '../content/export.js';

interface UserCtx {
  id: string;
  role: string;
  emailVerified?: boolean;
  _json?: { roles: string[] };
}

function buildApp(user: UserCtx | null = null) {
  const app = new Hono();
  const mockDb = {};

  app.use('*', async (c, next) => {
    c.set('db' as never, mockDb as never);
    c.set('user' as never, user as never);
    await next();
  });

  app.route('/', exportApp);

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: 'Internal Server Error' }, 500);
  });

  return app;
}

const operatorUser: UserCtx = {
  id: 'operator-1',
  role: 'owner',
  emailVerified: true,
  _json: { roles: ['super-admin'] },
};
const customerAdminUser: UserCtx = { id: 'admin-1', role: 'admin', emailVerified: true };
const regularUser: UserCtx = { id: 'user-1', role: 'user' };

describe('Export API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    mockSiteQueries.getSiteContentActor.mockImplementation(async (_db: unknown, userId: string) => {
      if (userId === operatorUser.id) return operatorUser;
      if (userId === customerAdminUser.id) {
        return { id: customerAdminUser.id, role: 'admin', emailVerified: true, _json: {} };
      }
      return null;
    });
  });

  afterEach(() => {
    delete process.env.REVEALUI_DEPLOYMENT_MODE;
  });

  describe('Authentication and Authorization', () => {
    it('rejects unauthenticated users', async () => {
      const app = buildApp(null);
      const res = await app.request('/export/posts');

      expect(res.status).toBe(401);
    });

    it('rejects non-admin users', async () => {
      const app = buildApp(regularUser);
      const res = await app.request('/export/posts');

      expect(res.status).toBe(403);
    });

    it('rejects customer admin exporting users on hosted deployments', async () => {
      const app = buildApp(customerAdminUser);
      const res = await app.request('/export/users');

      expect(res.status).toBe(403);
      expect(mockUserQueries.getAllUsers).not.toHaveBeenCalled();
    });

    it('allows verified operator with owner role to export users on hosted deployments', async () => {
      mockUserQueries.getAllUsers.mockResolvedValue([
        { id: 'u1', email: 'user@test.com', role: 'viewer' },
      ]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/users');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.count).toBe(1);
    });

    it('allows verified operator with viewer role to export users on hosted deployments', async () => {
      const viewerOperator: UserCtx = { id: 'operator-viewer', role: 'viewer' };
      mockSiteQueries.getSiteContentActor.mockResolvedValueOnce({
        id: viewerOperator.id,
        role: 'viewer',
        emailVerified: true,
        _json: { roles: ['super-admin'] },
      });
      mockUserQueries.getAllUsers.mockResolvedValue([
        { id: 'u1', email: 'user@test.com', role: 'viewer' },
      ]);

      const app = buildApp(viewerOperator);
      const res = await app.request('/export/users');

      expect(res.status).toBe(200);
    });

    it('allows install admin to export users on forge deployments', async () => {
      process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
      mockUserQueries.getAllUsers.mockResolvedValue([
        { id: 'u1', email: 'user@test.com', role: 'viewer' },
      ]);

      const app = buildApp(customerAdminUser);
      const res = await app.request('/export/users');

      expect(res.status).toBe(200);
    });
  });

  describe('Collection Scoping', () => {
    it('scopes posts and media exports to caller for customer admins on hosted', async () => {
      mockPostQueries.getAllPosts.mockResolvedValue([]);
      mockMediaQueries.getAllMedia.mockResolvedValue([]);

      const app = buildApp(customerAdminUser);
      await app.request('/export/posts?status=published');
      await app.request('/export/media');

      expect(mockPostQueries.getAllPosts).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ status: 'published', authorId: customerAdminUser.id }),
      );
      expect(mockMediaQueries.getAllMedia).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ uploadedBy: customerAdminUser.id }),
      );
    });

    it('passes deployment-aware access scope for sites and pages exports', async () => {
      mockSiteQueries.getAllSites.mockResolvedValue([]);
      mockPageQueries.getPages.mockResolvedValue([]);

      const app = buildApp(customerAdminUser);
      await app.request('/export/sites?status=active');
      await app.request('/export/pages?status=published');

      expect(mockSiteQueries.getAllSites).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          status: 'active',
          access: expect.objectContaining({ mode: 'hosted' }),
        }),
      );
      expect(mockPageQueries.getPages).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          status: 'published',
          access: expect.objectContaining({ mode: 'hosted' }),
        }),
      );
    });

    it('does not restrict authorId or uploadedBy for platform operator', async () => {
      mockPostQueries.getAllPosts.mockResolvedValue([]);
      mockMediaQueries.getAllMedia.mockResolvedValue([]);

      const app = buildApp(operatorUser);
      await app.request('/export/posts');
      await app.request('/export/media');

      expect(mockPostQueries.getAllPosts).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ authorId: undefined }),
      );
      expect(mockMediaQueries.getAllMedia).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({ uploadedBy: undefined }),
      );
    });
  });

  describe('JSON Export', () => {
    it('exports posts as JSON by default', async () => {
      mockPostQueries.getAllPosts.mockResolvedValue([
        { id: 'p1', title: 'Post 1', status: 'published' },
        { id: 'p2', title: 'Post 2', status: 'draft' },
      ]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/posts');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.collection).toBe('posts');
      expect(body.count).toBe(2);
      expect(body.data).toHaveLength(2);
    });

    it('exports sites with status filter', async () => {
      mockSiteQueries.getAllSites.mockResolvedValue([
        { id: 's1', name: 'Site 1', status: 'active' },
      ]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/sites?status=active');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.collection).toBe('sites');
      expect(body.count).toBe(1);
    });

    it('serializes Date objects to ISO strings', async () => {
      const date = new Date('2026-01-15T12:00:00Z');
      mockPostQueries.getAllPosts.mockResolvedValue([{ id: 'p1', title: 'Test', createdAt: date }]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/posts');

      const body = await res.json();
      expect(body.data[0].createdAt).toBe('2026-01-15T12:00:00.000Z');
    });

    it('strips sensitive fields from user exports', async () => {
      mockUserQueries.getAllUsers.mockResolvedValue([
        {
          id: 'u1',
          email: 'user@test.com',
          password: '$2b$12$hashedpassword',
          mfaSecret: 'JBSWY3DPEHPK3PXP',
          mfaBackupCodes: '["code1","code2"]',
          emailVerificationToken: 'tok-123',
          sshKeyFingerprint: 'SHA256:abc',
          role: 'admin',
        },
      ]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/users');

      const body = await res.json();
      const user = body.data[0];
      expect(user.email).toBe('user@test.com');
      expect(user.role).toBe('admin');
      expect(user.password).toBeUndefined();
      expect(user.mfaSecret).toBeUndefined();
      expect(user.mfaBackupCodes).toBeUndefined();
      expect(user.emailVerificationToken).toBeUndefined();
      expect(user.sshKeyFingerprint).toBeUndefined();
    });
  });

  describe('CSV Export', () => {
    it('exports posts as CSV', async () => {
      mockPostQueries.getAllPosts.mockResolvedValue([
        { id: 'p1', title: 'Hello World', status: 'published' },
      ]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/posts?format=csv');

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/csv');
      expect(res.headers.get('Content-Disposition')).toContain('attachment');
      expect(res.headers.get('Content-Disposition')).toContain('.csv');

      const csv = await res.text();
      expect(csv).toContain('id,title,status');
      expect(csv).toContain('p1,Hello World,published');
    });

    it('returns empty string for empty collection CSV export', async () => {
      mockPostQueries.getAllPosts.mockResolvedValue([]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/posts?format=csv');

      expect(res.status).toBe(200);
      const csv = await res.text();
      expect(csv).toBe('');
    });
  });

  describe('Validation', () => {
    it('rejects invalid collection names', async () => {
      const app = buildApp(operatorUser);
      const res = await app.request('/export/tickets');

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid collection');
    });

    it('returns empty data for collection with no rows', async () => {
      mockMediaQueries.getAllMedia.mockResolvedValue([]);

      const app = buildApp(operatorUser);
      const res = await app.request('/export/media');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.count).toBe(0);
      expect(body.data).toEqual([]);
    });
  });
});
