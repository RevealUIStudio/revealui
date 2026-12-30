import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@revealui/core/features', () => ({
  getFeaturesForTier: vi.fn(() => ({ ai: false, aiLocal: true })),
  getRequiredTier: vi.fn(() => 'Pro'),
  isFeatureEnabled: vi.fn(() => false),
}));

vi.mock('@revealui/core/license', () => ({
  getCurrentTier: vi.fn(() => 'free'),
  getGraceConfig: vi.fn(() => ({ gracePeriodDays: 7 })),
  getLicensePayload: vi.fn(() => null),
  getLicenseStatus: vi.fn(() => ({ status: 'unlicensed' })),
  hostMatchesLicensedDomains: vi.fn(() => true),
}));

vi.mock('@revealui/config/stripe-mode', () => ({
  getConfiguredStripeMode: vi.fn(() => 'test'),
}));

vi.mock('../../lib/nudges/milestone-meters.js', () => ({
  recordMilestoneMeterFirstSafe: vi.fn(),
  UPGRADE_INTENT_METER_NAME: 'upgrade_intent',
}));

vi.mock('../x402.js', () => ({
  buildPaymentRequired: vi.fn(() => ({})),
  encodePaymentRequired: vi.fn(() => ''),
  getAdvertisedCurrencyLabel: vi.fn(() => 'USDC'),
  getX402Config: vi.fn(() => ({ enabled: false })),
  verifyPayment: vi.fn(async () => ({ valid: false })),
}));

import { requireAIAccess, requireFeature } from '../license.js';

type Env = {
  Variables: {
    aiAccessMode?: 'local' | 'full';
    entitlements?: { tier: 'free' | 'pro'; features: Record<string, boolean> };
  };
};

function makeApp(tier: 'free' | 'pro') {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('entitlements', {
      tier,
      features: { ai: tier === 'pro', aiLocal: true },
    });
    await next();
  });

  app.get('/stream', requireAIAccess({ mode: 'entitlements' }), (c) =>
    c.json({ ok: true, aiAccessMode: c.get('aiAccessMode') ?? 'full' }),
  );
  app.get(
    '/agent-tasks',
    requireFeature('ai', { mode: 'entitlements', allowFreeSelfHostedBuiltins: true }),
    (c) => c.json({ ok: true }),
  );
  app.get('/pro-only', requireFeature('ai', { mode: 'entitlements' }), (c) => c.json({ ok: true }));
  app.get(
    '/agents/:id/tasks',
    requireFeature('ai', {
      mode: 'entitlements',
      allowFreeSelfHostedBuiltins: true,
      builtinAgentIdParam: 'id',
    }),
    (c) => c.json({ ok: true, id: c.req.param('id') }),
  );
  return app;
}

describe('free self-hosted forge built-in agent middleware gates', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps Free hosted local-only on requireAIAccess and 403 on agent-tasks and built-in routes', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const app = makeApp('free');

    const streamRes = await app.request('/stream');
    expect(streamRes.status).toBe(200);
    expect(await streamRes.json()).toEqual({ ok: true, aiAccessMode: 'local' });

    expect((await app.request('/agent-tasks')).status).toBe(403);
    expect((await app.request('/pro-only')).status).toBe(403);
    expect((await app.request('/agents/revealui-creator/tasks')).status).toBe(403);
  });

  it('allows Free forge full provider access on requireAIAccess and built-in agent routes, while blocking custom agents and pro-only routes', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const app = makeApp('free');

    const streamRes = await app.request('/stream');
    expect(streamRes.status).toBe(200);
    expect(await streamRes.json()).toEqual({ ok: true, aiAccessMode: 'full' });

    expect((await app.request('/agent-tasks')).status).toBe(200);
    expect((await app.request('/agents/revealui-creator/tasks')).status).toBe(200);
    expect((await app.request('/agents/revealui-ticket-agent/tasks')).status).toBe(200);

    // Custom agents and non-builtin AI routes remain Pro-gated
    expect((await app.request('/agents/custom-agent-1/tasks')).status).toBe(403);
    expect((await app.request('/pro-only')).status).toBe(403);
  });

  it('leaves Pro tier behavior unchanged on both hosted and forge', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const app = makeApp('pro');

    expect((await app.request('/stream')).status).toBe(200);
    expect((await app.request('/agent-tasks')).status).toBe(200);
    expect((await app.request('/agents/custom-agent-1/tasks')).status).toBe(200);
    expect((await app.request('/pro-only')).status).toBe(200);
  });
});
