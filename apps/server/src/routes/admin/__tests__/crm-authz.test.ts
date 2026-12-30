/**
 * Every CRM route is behind one gate: flag off is 404, no session is 401,
 * and anyone who is not the platform operator is 403, before any database
 * access. The route list comes from the app itself, so a new route is
 * covered without editing this test.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from '@revealui/db/client';
import { Hono } from 'hono';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crmApp from '../crm.js';

type TestUser = { id: string; role: string; emailVerified?: boolean; _json?: unknown };

const FLEET_OPERATOR: TestUser = {
  id: 'op-1',
  role: 'admin',
  emailVerified: true,
  _json: { roles: ['super-admin'] },
};
const TENANT_OWNER: TestUser = { id: 'owner-1', role: 'owner', emailVerified: true };
const TENANT_ADMIN: TestUser = { id: 'admin-1', role: 'admin', emailVerified: true };
const EDITOR: TestUser = { id: 'editor-1', role: 'editor', emailVerified: true };

const SAMPLE_ID = '00000000-0000-4000-8000-000000000001';

/** Any property access on this stub fails the test: the gate must stop first. */
const untouchableDb = new Proxy(
  {},
  {
    get() {
      throw new Error('database touched before the CRM gate');
    },
  },
) as Database;

function createApp(user: TestUser | null) {
  const app = new Hono<{ Variables: { db: Database; user?: TestUser } }>();
  app.use('*', async (c, next) => {
    c.set('db', untouchableDb);
    if (user) c.set('user', user);
    await next();
  });
  app.route('/', crmApp);
  return app;
}

// Hono lists each validator and handler of a route separately; keep one entry per route.
const ROUTES = [
  ...new Map(
    crmApp.routes
      .filter((route) => route.method !== 'ALL')
      .map((route) => [`${route.method} ${route.path}`, route] as const),
  ).values(),
].map((route) => ({ method: route.method, path: route.path.split(':id').join(SAMPLE_ID) }));

function request(method: string, path: string): Request {
  const init: RequestInit = { method };
  if (method !== 'GET') {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify({ title: 'Demo Pilot' });
  }
  return new Request(`http://localhost${path}`, init);
}

describe('CRM route gate', () => {
  const original = process.env.REVEALUI_CRM_ENABLED;

  beforeEach(() => {
    process.env.REVEALUI_CRM_ENABLED = 'true';
  });

  afterEach(() => {
    if (original === undefined) delete process.env.REVEALUI_CRM_ENABLED;
    else process.env.REVEALUI_CRM_ENABLED = original;
  });

  it('discovers every CRM route', () => {
    // 4 organization, 4 contact, 5 deal, 2 activity and 6 archive or restore routes.
    expect(ROUTES).toHaveLength(21);
  });

  for (const { method, path } of ROUTES) {
    describe(`${method} ${path}`, () => {
      it('returns 404 when the flag is off, even for the operator', async () => {
        process.env.REVEALUI_CRM_ENABLED = 'false';
        const res = await createApp(FLEET_OPERATOR).fetch(request(method, path));
        expect(res.status).toBe(404);
      });

      it('returns 401 without a session', async () => {
        const res = await createApp(null).fetch(request(method, path));
        expect(res.status).toBe(401);
      });

      for (const [label, user] of [
        ['tenant owner', TENANT_OWNER],
        ['tenant admin', TENANT_ADMIN],
        ['editor', EDITOR],
      ] as const) {
        it(`returns 403 for a ${label}`, async () => {
          const res = await createApp(user).fetch(request(method, path));
          expect(res.status).toBe(403);
        });
      }
    });
  }
});

describe('CRM flag gate position in app.ts', () => {
  // Source order is registration order in Hono. The flag gate must be registered
  // before session, tenant, entitlement and CSRF middleware so a disabled CRM is
  // a plain 404 for every method and caller.
  const appFile = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'app.ts');
  const source = ts.createSourceFile(
    appFile,
    readFileSync(appFile, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );

  /** Source position of the first `app.use(<path>, <middleware...>)` whose path and middleware text match. */
  function firstUse(path: string, middleware: string): number {
    let found = -1;
    const visit = (node: ts.Node): void => {
      if (
        found === -1 &&
        ts.isCallExpression(node) &&
        node.expression.getText(source) === 'app.use' &&
        node.arguments[0]?.getText(source) === `'${path}'` &&
        node.arguments.slice(1).some((arg) => arg.getText(source).includes(middleware))
      ) {
        found = node.getStart(source);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }

  for (const [crmPath, apiPath] of [
    ['/api/admin/crm/*', '/api/*'],
    ['/api/v1/admin/crm/*', '/api/v1/*'],
  ] as const) {
    it(`mounts the flag gate for ${crmPath} before auth, tenant, entitlement and CSRF`, () => {
      const gate = firstUse(crmPath, 'crmFlagGate');
      expect(gate).toBeGreaterThan(-1);
      for (const middleware of [
        'optionalAuth',
        'optionalTenant',
        'entitlementMiddleware',
        'csrfMiddleware',
      ]) {
        const other = firstUse(apiPath, middleware);
        expect(other).toBeGreaterThan(-1);
        expect(gate).toBeLessThan(other);
      }
    });
  }
});
