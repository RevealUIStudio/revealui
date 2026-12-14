/**
 * A failed CRM read or write never leaks a driver message or the request URL.
 *
 * The database stand-in throws an error whose message holds a marker (the
 * kind of text a driver puts in a message: the value it choked on). The app
 * runs behind the real app error handler, with the logger and Sentry spied
 * and error_events capture recorded. Neither the response, the logs, Sentry
 * nor error_events may carry the marker or the query string.
 */

import { logger } from '@revealui/core/observability/logger';
import type { Database } from '@revealui/db/client';
import * as Sentry from '@sentry/node';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../middleware/error.js';
import crmApp from '../admin/crm.js';

const persisted = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock('@revealui/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/db')>()),
  getClient: () => ({
    insert: () => ({
      values: async (values: unknown) => {
        persisted.calls.push(values);
      },
    }),
  }),
}));

const DRIVER_MARKER = 'driver-leak-marker-9f3a';
const QUERY_MARKER = 'query-leak-marker-8c1d';
const EMAIL_MARKER = 'leaky.buyer@example.invalid';
const ID = '00000000-0000-4000-8000-000000000001';

const OPERATOR = {
  id: 'crm-operator-1',
  role: 'admin',
  emailVerified: true as const,
  _json: { roles: ['super-admin'] },
};

/** Every database call throws a driver-shaped error that quotes the marker, SQLSTATE in the cause. */
function failingDb(): Database {
  const fail = () => {
    const driver = Object.assign(
      new Error(`invalid input syntax for "${DRIVER_MARKER}" (${EMAIL_MARKER})`),
      {
        code: '22021',
      },
    );
    throw new Error(`Failed query: select ... params: ${DRIVER_MARKER}`, { cause: driver });
  };
  return new Proxy({} as object, { has: () => true, get: () => fail }) as unknown as Database;
}

function createApp(user: object = OPERATOR, db: Database = failingDb()) {
  const app = new Hono<{ Variables: { db: Database; user?: object } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('user', user);
    await next();
  });
  app.route('/', crmApp);
  app.onError(errorHandler);
  return app;
}

function describeValue(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      cause: describeValue(value.cause),
    };
  }
  return value;
}

function dump(calls: unknown[][]): string {
  return JSON.stringify(calls, (_key, value) => describeValue(value));
}

const logSpies = () =>
  (['error', 'warn', 'info', 'debug'] as const).map((level) => vi.spyOn(logger, level));

describe('CRM failures never leak driver messages or the request URL', () => {
  const original = process.env.REVEALUI_CRM_ENABLED;
  let spies: ReturnType<typeof logSpies>;

  beforeEach(() => {
    process.env.REVEALUI_CRM_ENABLED = 'true';
    persisted.calls.length = 0;
    vi.mocked(Sentry.captureException).mockClear();
    vi.mocked(Sentry.captureMessage).mockClear();
    spies = logSpies();
    for (const spy of spies) spy.mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (original === undefined) delete process.env.REVEALUI_CRM_ENABLED;
    else process.env.REVEALUI_CRM_ENABLED = original;
  });

  function observed(): string {
    return [
      dump(spies.flatMap((spy) => spy.mock.calls)),
      dump(vi.mocked(Sentry.captureException).mock.calls),
      dump(vi.mocked(Sentry.captureMessage).mock.calls),
      JSON.stringify(persisted.calls),
    ].join('\n');
  }

  const REQUESTS: [string, string, unknown?][] = [
    ['GET', `/organizations?q=${QUERY_MARKER}`],
    ['GET', `/organizations/${ID}?note=${QUERY_MARKER}`],
    ['GET', `/contacts?q=${EMAIL_MARKER}&x=${QUERY_MARKER}`],
    ['GET', `/contacts/${ID}?x=${QUERY_MARKER}`],
    ['GET', `/deals?ownerId=${QUERY_MARKER}`],
    ['GET', `/deals/${ID}?x=${QUERY_MARKER}`],
    ['GET', `/deals/${ID}/activities?x=${QUERY_MARKER}`],
    ['POST', `/contacts?x=${QUERY_MARKER}`, { displayName: 'Demo Buyer', email: EMAIL_MARKER }],
    ['PATCH', `/deals/${ID}?x=${QUERY_MARKER}`, { title: 'Demo Pilot' }],
    ['POST', `/deals/${ID}/stage?x=${QUERY_MARKER}`, { to: 'pilot' }],
    ['POST', `/deals/${ID}/archive?x=${QUERY_MARKER}`],
  ];

  for (const [method, path, body] of REQUESTS) {
    it(`${method} ${path.split('?')[0]} answers a generic 500`, async () => {
      const init: RequestInit = { method };
      if (body !== undefined) {
        init.headers = { 'Content-Type': 'application/json' };
        init.body = JSON.stringify(body);
      }

      const res = await createApp().request(path, init);
      const text = await res.text();

      expect(res.status).toBe(500);
      expect(text).toMatch(/CRM (read|write) failed/);
      for (const secret of [DRIVER_MARKER, QUERY_MARKER, EMAIL_MARKER, 'x=']) {
        expect(text).not.toContain(secret);
        expect(observed()).not.toContain(secret);
      }
      // The app error handler (Sentry exception, error_events) is never reached.
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(persisted.calls).toHaveLength(0);
      // Ops still sees the failure: one sanitized report with only the SQLSTATE.
      expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
      expect(vi.mocked(Sentry.captureMessage).mock.calls[0]?.[1]).toMatchObject({
        tags: { sqlstate: '22021' },
      });
    });
  }

  it('answers an unexpected non-HTTP error with a generic 500 and no message', async () => {
    // An operator whose id cannot be read: the handler fails outside any guard.
    const hostile = {
      role: 'admin',
      emailVerified: true as const,
      _json: { roles: ['super-admin'] },
      get id(): string {
        throw new Error(`user lookup failed ${DRIVER_MARKER}`);
      },
    };
    const res = await createApp(hostile).request(`/deals?x=${QUERY_MARKER}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Demo Pilot' }),
    });
    const text = await res.text();

    expect(res.status).toBe(500);
    expect(text).toContain('CRM request failed');
    expect(observed()).not.toContain(DRIVER_MARKER);
    expect(observed()).not.toContain(QUERY_MARKER);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(persisted.calls).toHaveLength(0);
  });

  it('rejects NUL and control characters in search and owner filters before the database', async () => {
    const touched = vi.fn();
    const watched = new Proxy({} as object, {
      get() {
        touched();
        throw new Error(DRIVER_MARKER);
      },
    }) as unknown as Database;
    const app = createApp(OPERATOR, watched);

    for (const path of [
      '/contacts?q=%00',
      `/contacts?q=${EMAIL_MARKER}%00`,
      '/organizations?q=a%01b',
      '/deals?ownerId=%00',
      '/deals?ownerId=op%1F',
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(EMAIL_MARKER);
    }
    expect(touched).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});
