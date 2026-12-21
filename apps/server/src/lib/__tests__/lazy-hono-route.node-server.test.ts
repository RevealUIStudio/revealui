/**
 * Regression for production GET /api/og 500s on Node 26.15.x
 * (Sentry REVEALUI-SERVER-M, TypeError: Illegal invocation).
 *
 * Existing createLazyHonoRoute tests call app.request(), which hands Hono a
 * real Request and never constructs the @hono/node-server lightweight
 * request. Serving the parent app through @hono/node-server is required to
 * catch `new Request(url, c.req.raw)` throwing when undici brand-checks
 * duplex on that lightweight object.
 */
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLazyHonoRoute } from '../lazy-hono-route.js';

describe('createLazyHonoRoute via @hono/node-server', () => {
  let server: ReturnType<typeof serve>;
  let base = '';

  beforeAll(async () => {
    const child = new Hono();
    child.get('/', (c) => c.text(`og:${c.req.query('title') ?? 'default'}`));
    child.get('/preview', (c) => c.text('preview-ok'));
    child.post('/echo', async (c) => {
      const body = await c.req.text();
      return c.text(`echo:${body}:method=${c.req.method}`);
    });

    const parent = new Hono();
    parent.route(
      '/api/og',
      createLazyHonoRoute(async () => ({ default: child })),
    );

    await new Promise<void>((resolve) => {
      server = serve(
        { fetch: parent.fetch, port: 0, hostname: '127.0.0.1' },
        (info: AddressInfo) => {
          base = `http://127.0.0.1:${String(info.port)}`;
          resolve();
        },
      );
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  });

  it('forwards GET /api/og?title=Hello to child GET / with the query string', async () => {
    const res = await fetch(`${base}/api/og?title=Hello`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('og:Hello');
  });

  it('forwards a nested path under the mount to the child route', async () => {
    const res = await fetch(`${base}/api/og/preview`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('preview-ok');
  });

  it('forwards POST method and body to the child route', async () => {
    const res = await fetch(`${base}/api/og/echo`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello-og-body',
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('echo:hello-og-body:method=POST');
  });
});
