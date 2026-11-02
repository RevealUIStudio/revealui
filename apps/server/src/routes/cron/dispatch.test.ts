import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const responses = new Map<string, { status: number; body: unknown } | Error | Response>();
  const checkIns: Array<{ slug: string; status: string; id: string }> = [];
  const forwarded: Array<{ url: string; method: string; cronSecret: string | null }> = [];

  function stubApp() {
    return {
      fetch: async (req: Request) => {
        forwarded.push({
          url: req.url,
          method: req.method,
          cronSecret: req.headers.get('X-Cron-Secret'),
        });
        const configured = responses.get(new URL(req.url).pathname);
        if (configured instanceof Error) throw configured;
        if (configured instanceof Response) return configured.clone();
        return configured
          ? Response.json(configured.body, { status: configured.status })
          : Response.json({ ok: true });
      },
    };
  }

  const sentry = {
    withMonitor: vi.fn((slug: string, callback: () => unknown, _config?: unknown) => {
      void slug;
      return callback();
    }),
    captureCheckIn: vi.fn(),
  };

  return {
    forwarded,
    responses,
    checkIns,
    stubApp,
    sentry,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock('@revealui/core/observability/logger', () => ({
  logger: hoisted.logger,
}));

vi.mock('@sentry/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sentry/node')>();
  hoisted.sentry.withMonitor.mockImplementation(actual.withMonitor);
  return { ...actual, withMonitor: hoisted.sentry.withMonitor };
});

vi.mock('../billing.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./billing-readiness.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./cleanup.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./admission-paid-pending-expire.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./admission-waitlist-drain.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./cogs-breaker.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./drain-unreconciled.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./jobs-safety-net.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./lifecycle-emails.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./margin-snapshot.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./marketplace-payouts.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./revmarket-payouts.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./publish-scheduled.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./reconcile-customers.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./reconcile-entitlements.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./reconcile-stripe-subscriptions.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./reconcile-subscriptions.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./sweep-grace-periods.js', () => ({ default: hoisted.stubApp() }));
vi.mock('./uptime-check.js', () => ({ default: hoisted.stubApp() }));

import * as Sentry from '@sentry/node';
import dispatchApp from './dispatch.js';

const REVEALUI_CRON_SECRET = 'test-revealui-cron-secret-value!';
const CRON_SECRET = 'test-vercel-cron-secret-value!!!';

function setEnv(overrides: Record<string, string | undefined> = {}): void {
  process.env.REVEALUI_CRON_SECRET = REVEALUI_CRON_SECRET;
  process.env.CRON_SECRET = CRON_SECRET;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function clearEnv(): void {
  delete process.env.REVEALUI_CRON_SECRET;
  delete process.env.REVEALUI_CRON_SECRET_PREVIOUS;
  delete process.env.CRON_SECRET;
  delete process.env.CRON_SECRET_PREVIOUS;
}

async function invokeDispatch(opts: {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
}): Promise<Response> {
  return dispatchApp.fetch(
    new Request('http://localhost/dispatch', {
      method: opts.method,
      headers: opts.headers,
    }),
  );
}

const FAKE_SENTRY_DSN = 'https://example@o0.ingest.sentry.io/0';

beforeEach(() => {
  hoisted.forwarded.length = 0;
  hoisted.responses.clear();
  hoisted.checkIns.length = 0;
  Sentry.init({
    dsn: 'https://synthetic@example.invalid/1',
    environment: 'test',
    defaultIntegrations: false,
    skipOpenTelemetrySetup: true,
    sendClientReports: false,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1]) {
          if (
            header.type === 'check_in' &&
            typeof payload === 'object' &&
            payload !== null &&
            'monitor_slug' in payload &&
            'status' in payload &&
            'check_in_id' in payload
          ) {
            hoisted.checkIns.push({
              slug: String(payload.monitor_slug),
              status: String(payload.status),
              id: String(payload.check_in_id),
            });
          }
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  vi.clearAllMocks();
  setEnv();
  delete process.env.SENTRY_DSN;
  delete process.env.SENTRY_CRON_DISPATCH_SLUG;
});

afterEach(async () => {
  await Sentry.close();
  clearEnv();
  delete process.env.SENTRY_DSN;
  delete process.env.SENTRY_CRON_DISPATCH_SLUG;
});

describe('GET /dispatch (Vercel platform cron)', () => {
  it('returns 401 when Authorization is missing', async () => {
    const res = await invokeDispatch({ method: 'GET' });
    expect(res.status).toBe(401);
    expect(hoisted.forwarded).toHaveLength(0);
  });

  it('returns 200 for Authorization Bearer CRON_SECRET', async () => {
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('ok');
  });

  it('forwards REVEALUI_CRON_SECRET to sub-jobs, not the Vercel Bearer token', async () => {
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);
    expect(hoisted.forwarded.length).toBeGreaterThan(0);
    expect(hoisted.forwarded.every((job) => job.cronSecret === REVEALUI_CRON_SECRET)).toBe(true);
    expect(hoisted.forwarded.some((job) => job.cronSecret === CRON_SECRET)).toBe(false);
  });

  it('fans out GAP-256 drain and paid-pending expire jobs', async () => {
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);
    const urls = hoisted.forwarded.map((job) => job.url);
    expect(urls.some((u) => u.endsWith('/admission-waitlist-drain'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/admission-paid-pending-expire'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/margin-snapshot'))).toBe(true);
  });
});

describe('POST /dispatch (manual / WSL path)', () => {
  it('returns 200 for X-Cron-Secret matching REVEALUI_CRON_SECRET', async () => {
    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': REVEALUI_CRON_SECRET },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('ok');
  });

  it('still accepts lowercase x-cron-secret', async () => {
    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'x-cron-secret': REVEALUI_CRON_SECRET },
    });
    expect(res.status).toBe(200);
  });
});

describe('dispatch auth fail-closed', () => {
  it('returns 401 when the secret is wrong', async () => {
    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': 'wrong-secret-not-the-configured-one' },
    });
    expect(res.status).toBe(401);
    expect(hoisted.forwarded).toHaveLength(0);
  });

  it('returns 401 for Bearer with the wrong token', async () => {
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: 'Bearer wrong-secret-not-the-configured-one' },
    });
    expect(res.status).toBe(401);
    expect(hoisted.forwarded).toHaveLength(0);
  });

  it('returns 401 when both secrets are unset', async () => {
    setEnv({ REVEALUI_CRON_SECRET: undefined, CRON_SECRET: undefined });
    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': REVEALUI_CRON_SECRET },
    });
    expect(res.status).toBe(401);
    expect(hoisted.forwarded).toHaveLength(0);
  });
});

describe('dispatch rotation overlap', () => {
  const PREVIOUS_REVEALUI = 'previous-revealui-cron-secret!!';
  const PREVIOUS_VERCEL = 'previous-vercel-cron-secret!!!!';

  it('accepts X-Cron-Secret matching REVEALUI_CRON_SECRET_PREVIOUS', async () => {
    setEnv({ REVEALUI_CRON_SECRET_PREVIOUS: PREVIOUS_REVEALUI });
    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': PREVIOUS_REVEALUI },
    });
    expect(res.status).toBe(200);
  });

  it('accepts Authorization Bearer matching CRON_SECRET_PREVIOUS', async () => {
    setEnv({ CRON_SECRET_PREVIOUS: PREVIOUS_VERCEL });
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${PREVIOUS_VERCEL}` },
    });
    expect(res.status).toBe(200);
  });

  it('still fans out the current REVEALUI_CRON_SECRET during overlap', async () => {
    setEnv({ REVEALUI_CRON_SECRET_PREVIOUS: PREVIOUS_REVEALUI });
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);
    expect(hoisted.forwarded.every((job) => job.cronSecret === REVEALUI_CRON_SECRET)).toBe(true);
    expect(hoisted.forwarded.some((job) => job.cronSecret === PREVIOUS_REVEALUI)).toBe(false);
  });
});

describe('dispatch Sentry cron monitors', () => {
  it('does not open a Sentry cron monitor without SENTRY_DSN', async () => {
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);
    expect(hoisted.sentry.withMonitor).not.toHaveBeenCalled();
  });

  it('checks in the dispatch monitor and each monitored job when SENTRY_DSN is set', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);

    const slugs = hoisted.sentry.withMonitor.mock.calls.map((call) => call[0]);
    expect(slugs).toEqual([
      'vercel-cron-dispatch',
      'cron-drain-unreconciled',
      'cron-reconcile-subscriptions',
      'cron-reconcile-customers',
      'cron-reconcile-stripe-subscriptions',
      'cron-billing-readiness',
      'cron-sweep-grace-periods',
      'cron-reconcile-entitlements',
    ]);

    const dispatchConfig = hoisted.sentry.withMonitor.mock.calls[0]?.[2];
    expect(dispatchConfig).toEqual({
      schedule: { type: 'crontab', value: '0 6 * * *' },
      checkinMargin: 30,
      maxRuntime: 5,
      timezone: 'UTC',
      failureIssueThreshold: 1,
      recoveryThreshold: 1,
    });

    const jobConfig = hoisted.sentry.withMonitor.mock.calls[1]?.[2];
    expect(jobConfig).toEqual({
      schedule: { type: 'crontab', value: '0 6 * * *' },
      checkinMargin: 30,
      maxRuntime: 2,
      timezone: 'UTC',
      failureIssueThreshold: 1,
      recoveryThreshold: 1,
    });
  });

  it('uses SENTRY_CRON_DISPATCH_SLUG when set', async () => {
    setEnv({
      SENTRY_DSN: FAKE_SENTRY_DSN,
      SENTRY_CRON_DISPATCH_SLUG: 'custom-dispatch-slug',
    });
    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': REVEALUI_CRON_SECRET },
    });
    expect(res.status).toBe(200);
    expect(hoisted.sentry.withMonitor.mock.calls[0]?.[0]).toBe('custom-dispatch-slug');
  });

  it('does not check in when the request is unauthorized', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    const res = await invokeDispatch({ method: 'GET' });
    expect(res.status).toBe(401);
    expect(hoisted.sentry.withMonitor).not.toHaveBeenCalled();
  });
});

describe('dispatch outcome reporting through the installed Sentry SDK', () => {
  it.each([
    { name: 'HTTP failure', response: { status: 503, body: { error: 'dependency unavailable' } } },
    { name: 'required whole-job skip', response: { status: 200, body: { skipped: true } } },
    { name: 'required skipped status', response: { status: 200, body: { status: 'skipped' } } },
    { name: 'explicit failed outcome', response: { status: 200, body: { status: 'failed' } } },
    { name: 'unexpected exception', response: new Error('synthetic job failure') },
    { name: 'malformed JSON object', response: { status: 200, body: null } },
    { name: 'non-JSON response', response: new Response('unavailable', { status: 503 }) },
    {
      name: 'invalid JSON response',
      response: new Response('{invalid', { headers: { 'content-type': 'application/json' } }),
    },
  ])('reports $name as a failed job and dispatch, preserving later jobs', async ({ response }) => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    hoisted.responses.set('/drain-unreconciled', response);
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ status: 'partial', failed: 1 });
    expect(
      body.results.find((job: { name: string }) => job.name === 'drain-unreconciled'),
    ).toMatchObject({ outcome: 'error' });
    if (!(response instanceof Error) && !(response instanceof Response)) {
      expect(
        body.results.find((job: { name: string }) => job.name === 'drain-unreconciled'),
      ).toMatchObject({ status: response.status, body: response.body });
    }
    expect(hoisted.forwarded.some((job) => job.url.endsWith('/reconcile-entitlements'))).toBe(true);
    for (const slug of ['cron-drain-unreconciled', 'vercel-cron-dispatch']) {
      const checkIns = hoisted.checkIns.filter((checkIn) => checkIn.slug === slug);
      expect(checkIns.map((checkIn) => checkIn.status)).toEqual(['in_progress', 'error']);
      expect(checkIns[1]?.id).toBe(checkIns[0]?.id);
    }
  });

  it('preserves successful scans, numeric/nested skipped rows and optional disabled jobs', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    hoisted.responses.set('/drain-unreconciled', {
      status: 200,
      body: { scanned: 4, skipped: 2, critical: 1, results: [{ outcome: 'skipped-synthetic' }] },
    });
    hoisted.responses.set('/lifecycle-emails', { status: 200, body: { skipped: true } });
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', failed: 0 });
    expect(
      hoisted.checkIns.filter((c) => c.slug === 'vercel-cron-dispatch').map((c) => c.status),
    ).toEqual(['in_progress', 'ok']);
  });

  it('reports recovery on a new paired check-in after a partial run', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    hoisted.responses.set('/drain-unreconciled', { status: 502, body: { error: 'unavailable' } });
    const request = { method: 'GET' as const, headers: { Authorization: `Bearer ${CRON_SECRET}` } };
    const failed = await invokeDispatch(request);
    expect(failed.status).toBe(503);
    expect((await failed.json()).results[0]).toMatchObject({
      status: 502,
      body: { error: 'unavailable' },
      outcome: 'error',
    });
    hoisted.responses.clear();
    expect((await invokeDispatch(request)).status).toBe(200);
    for (const slug of ['cron-drain-unreconciled', 'vercel-cron-dispatch']) {
      const checkIns = hoisted.checkIns.filter((checkIn) => checkIn.slug === slug);
      expect(checkIns.map((checkIn) => checkIn.status)).toEqual([
        'in_progress',
        'error',
        'in_progress',
        'ok',
      ]);
      expect(checkIns[0]?.id).toBe(checkIns[1]?.id);
      expect(checkIns[2]?.id).toBe(checkIns[3]?.id);
      expect(checkIns[2]?.id).not.toBe(checkIns[0]?.id);
    }
  });

  it('rejects unauthorized requests without sending any check-in', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    expect((await invokeDispatch({ method: 'GET' })).status).toBe(401);
    expect(hoisted.checkIns).toHaveLength(0);
  });

  it('returns operational failure without a configured Sentry client', async () => {
    hoisted.responses.set('/drain-unreconciled', {
      status: 502,
      body: { error: 'dependency unavailable' },
    });
    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: 'partial', failed: 1 });
    expect(hoisted.checkIns).toHaveLength(0);
  });
});
