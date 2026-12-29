import { describe, expect, it } from 'vitest';
import {
  effectiveStoredLimits,
  getHostedLimitsForTier,
  getPerpetualLicenseMintLimits,
} from '../tier-limits.js';

describe('getPerpetualLicenseMintLimits (GAP-448 Agency Founding Kit)', () => {
  it('Agency / max perpetual is capped at 10 client deployments', () => {
    expect(getPerpetualLicenseMintLimits('max')).toEqual({ maxSites: 10 });
  });

  it('hosted Max uses the Pro domain model', () => {
    expect(getHostedLimitsForTier('max')).toMatchObject({
      maxRootDomains: 1,
      maxSubdomains: null,
      maxPages: null,
    });
    expect(getPerpetualLicenseMintLimits('max').maxSites).toBe(10);
  });

  it('Owner Edition and Enterprise perpetual keys omit caps', () => {
    expect(getPerpetualLicenseMintLimits('pro')).toEqual({});
    expect(getPerpetualLicenseMintLimits('enterprise')).toEqual({});
  });
});

describe('effectiveStoredLimits', () => {
  it('upgrades stored legacy caps and keeps hosted task metering', () => {
    const limits = effectiveStoredLimits('free', { maxSites: 1, maxUsers: 3, maxAgentTasks: 0 });
    expect(limits).toEqual({
      maxSites: 3,
      maxRootDomains: 1,
      maxSubdomains: 2,
      maxPages: 10,
      maxAgentTasks: 0,
    });
    expect(
      effectiveStoredLimits('pro', { maxSites: 5, maxUsers: 25, maxAgentTasks: 10_000 }),
    ).toEqual({
      maxRootDomains: 1,
      maxSubdomains: null,
      maxPages: null,
      maxAgentTasks: 10_000,
    });
    expect(effectiveStoredLimits('free', {})).not.toHaveProperty('maxAgentTasks');
  });
});
