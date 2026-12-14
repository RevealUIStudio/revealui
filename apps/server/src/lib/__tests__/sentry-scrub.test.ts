/**
 * The shared Sentry scrub with the real SDK (not mocked): a capture transport
 * records every envelope the SDK would send, and the SDK is initialised with
 * the same options index.ts and worker.ts use (sentryHygieneOptions). A real
 * @hono/node-server request carries a search marker in its query string, a
 * session cookie, a CSRF header and a POST body with contact fields; the error
 * events, the transactions and the breadcrumbs must carry none of them. Also
 * covers the error handler path (query-free url for Sentry and error_events,
 * code-only log when persisting fails) and a scrub that throws. Synthetic
 * values only.
 */

import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import * as Sentry from '@sentry/node';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../middleware/error.js';
import {
  scrubEvent,
  sentryBeforeBreadcrumb,
  sentryBeforeSend,
  sentryBeforeSendTransaction,
  sentryHygieneOptions,
  stripQuery,
} from '../sentry-scrub.js';

const inserts = vi.hoisted(() => ({ values: [] as Record<string, unknown>[], fail: false }));
const loggerCalls = vi.hoisted(() => ({ error: [] as unknown[][] }));

vi.mock('@revealui/db', () => ({
  getClient: () => ({
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        inserts.values.push(row);
        if (inserts.fail) {
          // A driver error whose message echoes the query parameters.
          throw Object.assign(new Error(`Failed query: select 1 params: ${String(row.url)}`), {
            code: '57P01',
          });
        }
      },
    }),
  }),
}));
vi.mock('@revealui/core/observability/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: (...args: unknown[]) => {
      loggerCalls.error.push(args);
    },
  },
}));

const MARKER = 'crm-search-marker-7f3a';
const COOKIE_MARKER = 'session-cookie-marker-91bc';
const BODY_MARKER = 'contact-body-marker-5d20';
const CSRF_MARKER = 'csrf-header-marker-c4e8';
const QUERY = `q=${MARKER}&ownerId=${MARKER}`;
const ALL_MARKERS = [MARKER, COOKIE_MARKER, BODY_MARKER, CSRF_MARKER];

const envelopes: unknown[] = [];
// The request data the SDK itself attached, seen after the SDK's own processors and before beforeSend.
const rawRequests: Record<string, unknown>[] = [];
let server: ReturnType<typeof serve>;
let base = '';

function sent(): string {
  return JSON.stringify(envelopes);
}

/** Every event payload of one envelope item type ('event' or 'transaction'). */
function payloads(type: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const envelope of envelopes as [unknown, [{ type: string }, Record<string, unknown>][]][]) {
    for (const [header, payload] of envelope[1]) {
      if (header.type === type) out.push(payload);
    }
  }
  return out;
}

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production');
  Sentry.init({
    dsn: 'https://public@o0.ingest.sentry.io/0',
    environment: 'test',
    tracesSampleRate: 1.0,
    ...sentryHygieneOptions(),
    transport: () => ({
      send: async (envelope) => {
        envelopes.push(envelope);
        return {};
      },
      flush: async () => true,
    }),
  });

  Sentry.addEventProcessor((event) => {
    rawRequests.push({ ...(event.request ?? {}) });
    return event;
  });

  const app = new Hono();
  app.onError(errorHandler);
  app.get('/api/admin/crm/contacts', (c) => {
    // The CRM reportFailure shape: a fixed label and tags, no URL.
    Sentry.captureMessage('CRM read failed', { level: 'error', tags: { sqlstate: '57014' } });
    return c.json({ success: false, error: 'CRM read failed' }, 500);
  });
  app.post('/api/admin/crm/contacts', async (c) => {
    // Read the body so the SDK has had the chance to capture it, then report.
    const body = await c.req.text();
    // What the logger does during a database outage: the full URL in console output.
    console.error(`Failed query: insert into contacts params: ${c.req.url} ${body}`);
    Sentry.captureMessage('CRM write failed', { level: 'error' });
    return c.json({ success: false }, 500);
  });
  app.get('/api/admin/crm/boom', (c) => {
    // The app error handler shape: the exception plus extra.url (with its query string).
    Sentry.captureException(new Error('middleware failed'), { extra: { url: c.req.url } });
    return c.json({ success: false }, 500);
  });
  app.get('/api/admin/crm/handled', () => {
    throw new Error('handler failed');
  });
  app.get('/api/admin/crm/traced', (c) =>
    // A server span with the URL, header and body attributes the SDK can record.
    Sentry.startSpan(
      {
        name: `GET /api/admin/crm/traced?${QUERY}`,
        op: 'http.server',
        forceTransaction: true,
        attributes: {
          'http.url': c.req.url,
          'http.target': `/api/admin/crm/traced?${QUERY}`,
          'http.query': QUERY,
          'url.full': c.req.url,
          'url.query': QUERY,
          'http.request.header.referer': `https://example.invalid/admin/crm?${QUERY}`,
          'http.request.header.cookie': `revealui-session=${COOKIE_MARKER}`,
          'http.request.header.authorization': `Bearer ${COOKIE_MARKER}`,
          'http.request.header.x_csrf_token': CSRF_MARKER,
          'http.request.header.user_agent': 'demo-agent',
          'http.request.body.data': `{"displayName":"${BODY_MARKER}"}`,
          'http.response.header.set_cookie': `revealui-session=${COOKIE_MARKER}`,
        },
      },
      () =>
        Sentry.startSpan(
          {
            name: `child ${c.req.url}`,
            attributes: { 'url.full': c.req.url, 'url.query': QUERY, 'http.target': `/x?${QUERY}` },
          },
          () => c.json({ success: true }, 200),
        ),
    ),
  );

  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
      base = `http://127.0.0.1:${String(info.port)}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await Sentry.close(2000);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
});

const REQUEST_HEADERS = {
  cookie: `revealui-session=${COOKIE_MARKER}`,
  authorization: `Bearer ${COOKIE_MARKER}`,
  'x-csrf-token': CSRF_MARKER,
  referer: `https://example.invalid/admin/crm?${QUERY}`,
  'user-agent': 'demo-agent',
};

describe('shared Sentry scrub (real SDK, capture transport)', () => {
  it('keeps markers and query strings out of error events, transactions and breadcrumbs', async () => {
    const paths = [
      ['GET', '/api/admin/crm/contacts'],
      ['GET', '/api/admin/crm/boom'],
      ['GET', '/api/admin/crm/traced'],
    ];
    for (const [method, path] of paths) {
      const res = await fetch(`${base + path}?${QUERY}`, { method, headers: REQUEST_HEADERS });
      await res.text();
    }
    const post = await fetch(`${base}/api/admin/crm/contacts?${QUERY}`, {
      method: 'POST',
      headers: { ...REQUEST_HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: BODY_MARKER, email: `${BODY_MARKER}@example.invalid` }),
    });
    await post.text();
    await Sentry.flush(2000);

    const events = payloads('event');
    const transactions = payloads('transaction');
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(transactions.length).toBeGreaterThanOrEqual(1);
    expect(events.some((event) => event.message === 'CRM read failed')).toBe(true);
    expect(events.some((event) => event.message === 'CRM write failed')).toBe(true);

    // Premise and integration setting: the SDK attaches cookies on its own, but the http
    // integration, told not to, does not capture the POST body.
    expect(rawRequests.some((request) => request.cookies !== undefined)).toBe(true);
    expect(rawRequests.every((request) => request.data === undefined)).toBe(true);

    const text = sent();
    for (const marker of ALL_MARKERS) expect(text).not.toContain(marker);
    expect(text).not.toContain('query_string');
    expect(text).not.toContain('?q=');
    expect(text).not.toContain('http.query');
    expect(text).not.toContain('url.query');
    expect(text).not.toContain('http.request.body');
    expect(text).not.toContain('x-csrf-token');
    expect(text).not.toContain('x_csrf_token');
    expect(text).not.toContain('"cookies"');
    expect(text).not.toContain('set_cookie');
    // No console breadcrumb survives, and the POST event keeps no request data.
    for (const payload of [...events, ...transactions]) {
      const crumbs = (payload.breadcrumbs ?? []) as { category?: string }[];
      expect(crumbs.some((crumb) => crumb.category === 'console')).toBe(false);
      const request = (payload.request ?? {}) as Record<string, unknown>;
      expect(request.data).toBeUndefined();
      expect(request.cookies).toBeUndefined();
    }
    // The scrub keeps the path and the allowlisted headers, so events stay useful.
    expect(text).toContain('/api/admin/crm/');
    expect(text).toContain('demo-agent');
  });

  it('applies the same scrub to the span attributes it was handed', async () => {
    const traced = payloads('transaction').find(
      (payload) => payload.transaction === 'GET /api/admin/crm/traced',
    );
    const contexts = traced?.contexts as { trace: { data: Record<string, unknown> } } | undefined;
    const trace = contexts?.trace;
    expect(trace).toBeDefined();
    if (!trace) return;
    expect(trace.data['http.request.header.referer']).toBe('https://example.invalid/admin/crm');
    expect(trace.data['http.request.header.user_agent']).toBe('demo-agent');
    expect(trace.data['http.request.header.cookie']).toBeUndefined();
    expect(trace.data['http.request.header.authorization']).toBeUndefined();
    expect(trace.data['http.request.body.data']).toBeUndefined();
  });

  it('error handler sends and stores the url without its query, and logs only a code when persisting fails', async () => {
    inserts.values.length = 0;
    loggerCalls.error.length = 0;
    inserts.fail = true;
    const before = envelopes.length;
    const res = await fetch(`${base}/api/admin/crm/handled?${QUERY}`, { headers: REQUEST_HEADERS });
    await res.text();
    await vi.waitFor(() => expect(loggerCalls.error.length).toBeGreaterThanOrEqual(2));
    await Sentry.flush(2000);
    inserts.fail = false;

    expect(inserts.values).toHaveLength(1);
    expect(inserts.values[0]?.url).toBe(`${base}/api/admin/crm/handled`);
    const persistFailure = loggerCalls.error.find((call) =>
      String(call[0]).includes('failed to persist'),
    );
    expect(persistFailure?.[1]).toBeUndefined();
    expect(persistFailure?.[2]).toEqual({ code: '57P01' });
    expect(JSON.stringify(loggerCalls.error)).not.toContain(MARKER);
    const after = JSON.stringify(envelopes.slice(before));
    expect(after).toContain('handler failed');
    expect(after).not.toContain(MARKER);
  });

  it('drops error events outside production but still scrubs transactions', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(sentryBeforeSend({ type: undefined, message: 'x' })).toBeNull();
    const transaction = sentryBeforeSendTransaction({
      type: 'transaction',
      transaction: `GET /a?${QUERY}`,
      request: { url: `https://example.invalid/a?${QUERY}`, query_string: QUERY },
    });
    expect(JSON.stringify(transaction)).not.toContain(MARKER);
    vi.stubEnv('NODE_ENV', 'production');
  });
});

describe('scrub failure', () => {
  function throwing(): Record<string, unknown> {
    const event: Record<string, unknown> = { message: 'x' };
    Object.defineProperty(event, 'request', {
      get() {
        throw new Error('scrub input is broken');
      },
    });
    return event;
  }

  it('drops the event, transaction or breadcrumb instead of sending it unscrubbed', () => {
    expect(sentryBeforeSend(throwing() as never)).toBeNull();
    expect(sentryBeforeSendTransaction(throwing() as never)).toBeNull();
    const breadcrumb = { category: 'http' } as Record<string, unknown>;
    Object.defineProperty(breadcrumb, 'data', {
      get() {
        throw new Error('broken');
      },
    });
    expect(sentryBeforeBreadcrumb(breadcrumb as never)).toBeNull();
  });
});

describe('scrubEvent', () => {
  it('cuts at the first ? only and leaves non-strings alone', () => {
    expect(stripQuery('/a/b?c=1?d=2')).toBe('/a/b');
    expect(stripQuery('/a/b')).toBe('/a/b');
    expect(stripQuery(42)).toBe(42);
  });

  it('keeps only allowlisted headers and drops cookies, body and query string', () => {
    const event = scrubEvent({
      request: {
        url: `https://example.invalid/api/admin/crm/contacts?${QUERY}`,
        query_string: QUERY,
        cookies: { 'revealui-session': COOKIE_MARKER },
        data: { displayName: BODY_MARKER },
        method: 'POST',
        headers: {
          cookie: `revealui-session=${COOKIE_MARKER}`,
          Authorization: `Bearer ${COOKIE_MARKER}`,
          'X-CSRF-Token': CSRF_MARKER,
          'user-agent': 'demo',
          'Content-Type': 'application/json',
          referer: `https://example.invalid/admin/crm?${QUERY}`,
        },
      },
      extra: { url: `/api/admin/crm/contacts?${QUERY}`, other: 1 },
      contexts: {
        trace: {
          trace_id: '0'.repeat(32),
          span_id: '0'.repeat(16),
          data: {
            'http.url': `/x?${QUERY}`,
            'http.query': QUERY,
            'http.method': 'GET',
            'http.request.header.referer': `https://example.invalid/y?${QUERY}`,
            'http.request.header.cookie': COOKIE_MARKER,
            'http.request.header.cookie_extra': COOKIE_MARKER,
            'http.request.header.authorization_token': COOKIE_MARKER,
            'http.request.header.x_csrf_token': CSRF_MARKER,
            'http.request.header.accept_language': 'en',
            'http.request.body.data': BODY_MARKER,
            'http.request.cookies': COOKIE_MARKER,
            'http.response.header.set_cookie': COOKIE_MARKER,
            'http.response.header.content_type': 'application/json',
          },
        },
      },
      spans: [
        {
          span_id: '1'.repeat(16),
          trace_id: '0'.repeat(32),
          start_timestamp: 0,
          description: `GET /x?${QUERY}`,
          data: { 'url.full': `https://example.invalid/x?${QUERY}`, 'url.query': QUERY },
        },
      ],
      breadcrumbs: [
        { category: 'console', message: `Failed query params: /z?${QUERY}` },
        {
          category: 'http',
          data: { url: `https://example.invalid/y?${QUERY}`, 'http.query': QUERY },
        },
      ],
    });
    expect(JSON.stringify(event)).not.toContain(MARKER);
    for (const marker of ALL_MARKERS) expect(JSON.stringify(event)).not.toContain(marker);
    expect(event.request).toEqual({
      url: 'https://example.invalid/api/admin/crm/contacts',
      method: 'POST',
      headers: {
        'user-agent': 'demo',
        'Content-Type': 'application/json',
        referer: 'https://example.invalid/admin/crm',
      },
    });
    expect(event.extra).toEqual({ url: '/api/admin/crm/contacts', other: 1 });
    expect(event.contexts?.trace?.data).toEqual({
      'http.url': '/x',
      'http.method': 'GET',
      'http.request.header.referer': 'https://example.invalid/y',
      'http.request.header.accept_language': 'en',
      'http.response.header.content_type': 'application/json',
    });
    expect(event.spans?.[0]?.description).toBe('GET /x');
    expect(event.breadcrumbs).toEqual([
      { category: 'http', data: { url: 'https://example.invalid/y' } },
    ]);
  });

  it('beforeBreadcrumb drops console crumbs and scrubs the others', () => {
    expect(sentryBeforeBreadcrumb({ category: 'console', message: `x?${QUERY}` })).toBeNull();
    const crumb = sentryBeforeBreadcrumb({
      category: 'http',
      data: { url: `https://example.invalid/y?${QUERY}`, 'http.query': QUERY },
    });
    expect(crumb?.data).toEqual({ url: 'https://example.invalid/y' });
  });
});
