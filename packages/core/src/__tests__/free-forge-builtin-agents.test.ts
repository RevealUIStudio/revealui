import { describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_IDS,
  isBuiltinAgentId,
  isFreeSelfHostedBuiltinAgentsAllowed,
} from '../deployment-mode.js';

describe('free self-hosted built-in agents helpers', () => {
  it('recognizes only shipped built-in agent IDs', () => {
    expect(BUILTIN_AGENT_IDS).toEqual(['revealui-creator', 'revealui-ticket-agent']);
    expect(isBuiltinAgentId('revealui-creator')).toBe(true);
    expect(isBuiltinAgentId('revealui-ticket-agent')).toBe(true);
    expect(isBuiltinAgentId('my-custom-agent')).toBe(false);
    expect(isBuiltinAgentId('')).toBe(false);
    expect(isBuiltinAgentId(null)).toBe(false);
    expect(isBuiltinAgentId(undefined)).toBe(false);
  });

  it('allows free built-in agents only when REVEALUI_DEPLOYMENT_MODE is explicitly forge', () => {
    expect(isFreeSelfHostedBuiltinAgentsAllowed({ REVEALUI_DEPLOYMENT_MODE: 'forge' })).toBe(true);
    expect(isFreeSelfHostedBuiltinAgentsAllowed({ REVEALUI_DEPLOYMENT_MODE: 'FORGE' })).toBe(true);
    expect(isFreeSelfHostedBuiltinAgentsAllowed({ REVEALUI_DEPLOYMENT_MODE: 'hosted' })).toBe(
      false,
    );
    expect(isFreeSelfHostedBuiltinAgentsAllowed({})).toBe(false);
    expect(isFreeSelfHostedBuiltinAgentsAllowed({ REVEALUI_DEPLOYMENT_MODE: 'self-hosted' })).toBe(
      false,
    );
  });
});
