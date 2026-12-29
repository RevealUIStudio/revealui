import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@revealui/core/features', () => ({
  isFeatureEnabled: vi.fn(() => false),
}));

vi.mock('@revealui/db/client', () => ({
  getClient: vi.fn(() => ({})),
}));

vi.mock('@/lib/access/account-feature', () => ({
  accountHasFeature: vi.fn(async () => false),
  platformOperatorHasFeature: vi.fn(async () => false),
}));

import { walkStepsForTier } from '@/lib/components/BeforeDashboard/onboarding-walk';
import { checkAIFeatureGate, checkBuiltinAgentFeatureGate } from '../ai-feature-gate';

describe('checkBuiltinAgentFeatureGate', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when unauthenticated', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const res = await checkBuiltinAgentFeatureGate(null);
    expect(res?.status).toBe(401);
  });

  it('returns 403 on hosted Free while allowing self-hosted Forge Free', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const hostedRes = await checkBuiltinAgentFeatureGate('user-1');
    expect(hostedRes?.status).toBe(403);

    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const forgeRes = await checkBuiltinAgentFeatureGate('user-1');
    expect(forgeRes).toBeNull();

    // Global Pro AI gate still blocks Free Forge
    const proGateRes = await checkAIFeatureGate('user-1');
    expect(proGateRes?.status).toBe(403);
  });
});

describe('walkStepsForTier for Free self-hosted built-in agents', () => {
  it('keeps hosted Free agent steps locked, and unlocks them on self-hosted Forge Free', () => {
    const hostedSteps = walkStepsForTier('free');
    expect(hostedSteps.find((s) => s.id === 'firstDayAction')?.href).toBe('/pages');
    expect(hostedSteps.find((s) => s.id === 'receiptedAction')?.kind).toBe('locked');

    const forgeSteps = walkStepsForTier('free', { allowFreeBuiltinAgents: true });
    expect(forgeSteps.find((s) => s.id === 'firstDayAction')?.href).toBe('/agents');
    expect(forgeSteps.find((s) => s.id === 'receiptedAction')?.kind).toBe('open');
    expect(forgeSteps.find((s) => s.id === 'receiptedAction')?.href).toBe('/agent-tasks');
  });
});
