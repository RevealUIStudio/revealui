import { describe, expect, it } from 'vitest';
import {
  checkNewLicenseDomains,
  checkPlanSites,
  getPlanLimitsForLicense,
  MAX_EXTRA_ROOT_DOMAINS,
  measurePlanSites,
  PLAN_LIMITS,
  rootDomainOf,
  TIER_LIMITS,
} from '../pricing.js';

const site = (domain?: string) => ({ settings: domain ? { domain } : {} });

describe('locked plan limits', () => {
  it.each(
    Object.keys(PLAN_LIMITS) as (keyof typeof PLAN_LIMITS)[],
  )('%s has unlimited team seats and self-hosted agent tasks', (plan) => {
    expect(PLAN_LIMITS[plan].teamSeats).toBeNull();
    expect(PLAN_LIMITS[plan].selfHostedAgentTasks).toBeNull();
  });

  it('limits Free to 1 root domain + 2 subdomains (up to 10 pages)', () => {
    expect(TIER_LIMITS.free).toMatchObject({
      rootDomains: 1,
      subdomains: 2,
      pages: 10,
      teamSeats: null,
    });
    const allowed = [site('acme.com'), site('docs.acme.com'), site('staging.acme.com')];
    expect(checkPlanSites(PLAN_LIMITS.free, allowed)).toBeNull();
    expect(checkPlanSites(PLAN_LIMITS.free, [...allowed, site('blog.acme.com')])?.code).toBe(
      'subdomain_limit',
    );
    expect(checkPlanSites(PLAN_LIMITS.free, [site('acme.com'), site('other.com')])?.code).toBe(
      'root_domain_limit',
    );
    expect(checkPlanSites(PLAN_LIMITS.free, [site(), site(), site()])).toBeNull();
    expect(checkPlanSites(PLAN_LIMITS.free, [site(), site(), site(), site()])?.code).toBe(
      'subdomain_limit',
    );
  });

  it('normalizes hostnames and multi-part suffixes', () => {
    expect(rootDomainOf('https://Docs.ACME.co.uk:443/about')).toBe('acme.co.uk');
    expect(rootDomainOf('acme.com.')).toBe('acme.com');
    expect(measurePlanSites([site('acme.com'), site('www.example.org')])).toMatchObject({
      roots: 2,
      subdomains: 1,
    });
  });

  it('upgrades legacy license caps to the current plan', () => {
    const legacyPro = { tier: 'pro', maxSites: 5, maxUsers: 25 };
    expect(getPlanLimitsForLicense(legacyPro)).toMatchObject({
      rootDomains: 1,
      subdomains: null,
      pages: null,
      teamSeats: null,
    });
    expect(getPlanLimitsForLicense({ tier: 'pro', perpetual: true, maxSites: 15 })).toEqual(
      PLAN_LIMITS.owner,
    );
    expect(getPlanLimitsForLicense({ tier: 'max' })).toEqual(PLAN_LIMITS.pro);
    expect(
      getPlanLimitsForLicense({ tier: 'max', perpetual: true, maxSites: 10 }).rootDomains,
    ).toBe(10);
    expect(getPlanLimitsForLicense({ tier: 'enterprise' })).toEqual(PLAN_LIMITS.enterprise);
    expect(getPlanLimitsForLicense(null)).toEqual(PLAN_LIMITS.free);
  });

  it('allows extra root domains only for Owner Edition, Pilot, and Launch', () => {
    expect(
      getPlanLimitsForLicense({ tier: 'pro', perpetual: true, extraRootDomains: 2 }).rootDomains,
    ).toBe(3);
    for (const plan of ['pilot', 'launch'] as const) {
      expect(getPlanLimitsForLicense({ tier: 'pro', plan, extraRootDomains: 1 }).rootDomains).toBe(
        2,
      );
      expect(checkNewLicenseDomains({ tier: 'pro', plan, extraRootDomains: 1 })).toBeNull();
    }
    expect(getPlanLimitsForLicense({ tier: 'pro' }, 3).rootDomains).toBe(1);
    expect(checkNewLicenseDomains({ tier: 'pro', extraRootDomains: 1 })).toContain('Pro includes');
    expect(checkNewLicenseDomains({ tier: 'pro', domains: ['a.com', 'b.com'] })).toContain(
      'Pro includes',
    );
    expect(checkNewLicenseDomains({ tier: 'pro', domains: ['a.com', 'docs.a.com'] })).toBeNull();
    expect(
      checkNewLicenseDomains({ tier: 'pro', domains: ['a.com', 'b.com'] }, ['a.com', 'b.com']),
    ).toBeNull();
    expect(
      checkNewLicenseDomains({ tier: 'pro', domains: ['a.com', 'c.com'] }, ['a.com', 'b.com']),
    ).not.toBeNull();
  });

  it.each([
    'a.github.io',
    'b.github.io',
    'a.co.ke',
    'b.co.ke',
  ])('treats %s as its own root domain under the full Public Suffix List', (domain) => {
    expect(rootDomainOf(domain)).toBe(domain);
    expect(rootDomainOf(`docs.${domain}`)).toBe(domain);
  });

  it.each([
    ['a.github.io', 'b.github.io'],
    ['a.co.ke', 'b.co.ke'],
  ])('enforces distinct Pro root domains for %s and %s', (first, second) => {
    expect(checkPlanSites(PLAN_LIMITS.pro, [site(first), site(second)])?.code).toBe(
      'root_domain_limit',
    );
    expect(checkNewLicenseDomains({ tier: 'pro', domains: [first, second] })).toContain(
      'Pro includes 1 root domain',
    );
    expect(checkNewLicenseDomains({ tier: 'pro', domains: [first, `docs.${first}`] })).toBeNull();
  });

  it('caps extra root domains on new licenses', () => {
    for (const claims of [
      { tier: 'pro', perpetual: true },
      { tier: 'pro', plan: 'pilot' as const },
      { tier: 'enterprise' },
    ]) {
      expect(
        checkNewLicenseDomains({ ...claims, extraRootDomains: MAX_EXTRA_ROOT_DOMAINS }),
      ).toBeNull();
      expect(
        checkNewLicenseDomains({ ...claims, extraRootDomains: MAX_EXTRA_ROOT_DOMAINS + 1 }),
      ).toContain('must not exceed');
    }
  });

  it('lets an existing over-limit account remove content without adding more', () => {
    const before = [site('a.com'), site('b.com')];
    expect(checkPlanSites(PLAN_LIMITS.free, before, before)).toBeNull();
    expect(checkPlanSites(PLAN_LIMITS.free, [site('a.com')], before)).toBeNull();
  });
});
