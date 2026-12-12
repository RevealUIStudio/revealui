import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const forwarded: Array<{ url: string; method: string; cronSecret: string | null }> = [];

  function stubApp() {
    return {
      fetch: async (req: Request) => {
        forwarded.push({
          url: req.url,
          method: req.method,
          cronSecret: req.headers.get('X-Cron-Secret'),
        });
        return Response.json({ ok: true });
      },
    };
  }

  const sentry = {
    withMonitor: vi.fn((slug: string, callback: () => unknown, _config?: unknown) => {
      void slug;
      return callback();
    }),
    captureCheckIn: vi.fn(),
    flush: vi.fn(async (_timeout?: number) => true),
  };

  return {
    forwarded,
    stubApp,
    sentry,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock('@revealui/core/observability/logger', () => ({
  logger: hoisted.logger,
}));

vi.mock('@sentry/node', () => hoisted.sentry);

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
  vi.clearAllMocks();
  hoisted.sentry.withMonitor.mockImplementation(
    (slug: string, callback: () => unknown, _config?: unknown) => {
      void slug;
      void _config;
      return callback();
    },
  );
  hoisted.sentry.flush.mockImplementation(async () => true);
  setEnv();
  delete process.env.SENTRY_DSN;
  delete process.env.SENTRY_CRON_DISPATCH_SLUG;
});

afterEach(() => {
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
    expect(hoisted.sentry.flush).not.toHaveBeenCalled();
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
    expect(hoisted.sentry.flush).not.toHaveBeenCalled();
  });

  it.each(['GET', 'POST'] as const)(
    'flushes Sentry with 2000 after the dispatch monitor resolves on %s',
    async (method) => {
      setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
      let dispatchMonitorResolved = false;
      hoisted.sentry.withMonitor.mockImplementation(
        async (slug: string, callback: () => unknown) => {
          const result = await callback();
          if (slug === 'vercel-cron-dispatch') dispatchMonitorResolved = true;
          return result;
        },
      );
      hoisted.sentry.flush.mockImplementation((timeout: number) => {
        expect(dispatchMonitorResolved).toBe(true);
        expect(timeout).toBe(2000);
        return Promise.resolve(true);
      });

      const res = await invokeDispatch({
        method,
        headers:
          method === 'GET'
            ? { Authorization: `Bearer ${CRON_SECRET}` }
            : { 'X-Cron-Secret': REVEALUI_CRON_SECRET },
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; failed: number; jobs: number };
      expect(body.status).toBe('ok');
      expect(body.failed).toBe(0);
      expect(body.jobs).toBeGreaterThan(0);
      expect(hoisted.sentry.flush).toHaveBeenCalledTimes(1);
      expect(hoisted.sentry.flush).toHaveBeenCalledWith(2000);
    },
  );

  it('still flushes when the monitored dispatch run throws', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    hoisted.sentry.withMonitor.mockImplementation(async (slug: string, callback: () => unknown) => {
      const result = await callback();
      if (slug === 'vercel-cron-dispatch') {
        throw new Error('dispatch run failed');
      }
      return result;
    });

    const res = await invokeDispatch({
      method: 'GET',
      headers: { Authorization: `Bearer ${CRON_SECRET}` },
    });

    expect(hoisted.sentry.flush).toHaveBeenCalledTimes(1);
    expect(hoisted.sentry.flush).toHaveBeenCalledWith(2000);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
  });

  it('keeps the monitor error when flush rejects after a thrown run', async () => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    hoisted.sentry.withMonitor.mockImplementation(async (slug: string, callback: () => unknown) => {
      const result = await callback();
      if (slug === 'vercel-cron-dispatch') {
        throw new Error('dispatch run failed');
      }
      return result;
    });
    hoisted.sentry.flush.mockRejectedValue(new Error('flush failed'));

    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': REVEALUI_CRON_SECRET },
    });

    expect(hoisted.sentry.flush).toHaveBeenCalledWith(2000);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
  });

  it.each([
    { label: 'false', setup: () => hoisted.sentry.flush.mockResolvedValue(false) },
    {
      label: 'a rejection',
      setup: () => hoisted.sentry.flush.mockRejectedValue(new Error('flush failed')),
    },
  ])('keeps the 200 dispatch response when Sentry.flush returns $label', async ({ setup }) => {
    setEnv({ SENTRY_DSN: FAKE_SENTRY_DSN });
    setup();

    const res = await invokeDispatch({
      method: 'POST',
      headers: { 'X-Cron-Secret': REVEALUI_CRON_SECRET },
    });

    expect(hoisted.sentry.flush).toHaveBeenCalledWith(2000);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; failed: number; jobs: number };
    expect(body.status).toBe('ok');
    expect(body.failed).toBe(0);
    expect(body.jobs).toBeGreaterThan(0);
  });
});
