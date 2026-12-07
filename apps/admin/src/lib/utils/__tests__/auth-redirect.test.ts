import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildAuthIntentQuery,
  parseBillingInterval,
  parseLicense,
  parseUpgrade,
  readAuthIntent,
  resolveAuthDest,
} from '../auth-redirect';

describe('auth-redirect module boundary', () => {
  it('is a shared module so the verify-email Route Handler can import it', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../auth-redirect.ts'),
      'utf8',
    );
    const afterHeader = src.replace(/^\uFEFF?\/\*[\s\S]*?\*\//, '').trimStart();
    expect(afterHeader.startsWith("'use client'")).toBe(false);
    expect(afterHeader.startsWith('"use client"')).toBe(false);
  });
});

const reader = (params: Record<string, string | null>) => ({
  get: (k: string) => params[k] ?? null,
});

describe('parseUpgrade', () => {
  it('accepts the known paid-plan deep links including enterprise', () => {
    expect(parseUpgrade('pro')).toBe('pro');
    expect(parseUpgrade('max')).toBe('max');
    expect(parseUpgrade('enterprise')).toBe('enterprise');
  });

  it('rejects unknown values and null', () => {
    expect(parseUpgrade('enterprise-deluxe')).toBeNull();
    expect(parseUpgrade('')).toBeNull();
    expect(parseUpgrade(null)).toBeNull();
  });
});

describe('resolveAuthDest enterprise', () => {
  it('routes enterprise to the billing page (sales-assisted; no Stripe session)', () => {
    expect(resolveAuthDest({ upgrade: 'enterprise', redirect: null, fallback: '/welcome' })).toBe(
      '/account/billing?upgrade=enterprise',
    );
  });
});

describe('parseBillingInterval', () => {
  it('accepts month and year and ignores anything else', () => {
    expect(parseBillingInterval('month')).toBe('month');
    expect(parseBillingInterval('year')).toBe('year');
    expect(parseBillingInterval('week')).toBeNull();
    expect(parseBillingInterval('')).toBeNull();
    expect(parseBillingInterval(null)).toBeNull();
  });
});

describe('parseLicense', () => {
  it('accepts only the buyable Pro Perpetual SKU', () => {
    expect(parseLicense('pro')).toBe('pro');
    expect(parseLicense('agency')).toBeNull();
    expect(parseLicense('enterprise')).toBeNull();
    expect(parseLicense('max')).toBeNull();
    expect(parseLicense('bogus')).toBeNull();
  });
});

describe('resolveAuthDest', () => {
  it('prefers a buyable perpetual license SKU over subscription upgrade', () => {
    expect(
      resolveAuthDest({
        upgrade: 'max',
        license: 'pro',
        redirect: '/somewhere',
        fallback: '/welcome',
      }),
    ).toBe('/account/license?license=pro');
  });

  it('prefers upgrade over redirect and fallback', () => {
    expect(resolveAuthDest({ upgrade: 'pro', redirect: '/somewhere', fallback: '/welcome' })).toBe(
      '/account/billing?upgrade=pro',
    );
  });

  it('carries interval=year and interval=month onto the billing checkout path', () => {
    expect(
      resolveAuthDest({
        upgrade: 'max',
        redirect: null,
        fallback: '/welcome',
        interval: 'year',
      }),
    ).toBe('/account/billing?upgrade=max&interval=year');
    expect(
      resolveAuthDest({
        upgrade: 'max',
        redirect: null,
        fallback: '/welcome',
        interval: 'month',
      }),
    ).toBe('/account/billing?upgrade=max&interval=month');
  });

  it('uses the redirect when there is no upgrade', () => {
    expect(resolveAuthDest({ upgrade: null, redirect: '/upgrade', fallback: '/welcome' })).toBe(
      '/upgrade',
    );
  });

  it('falls back when neither upgrade nor redirect is present', () => {
    expect(resolveAuthDest({ upgrade: null, redirect: null, fallback: '/welcome' })).toBe(
      '/welcome',
    );
  });
});

describe('buildAuthIntentQuery', () => {
  it('returns an empty string when there is no intent', () => {
    expect(buildAuthIntentQuery({ upgrade: null, redirect: null })).toBe('');
  });

  it('encodes upgrade and redirect into a query string', () => {
    const qs = buildAuthIntentQuery({ upgrade: 'max', redirect: '/upgrade?ref=email' });
    const parsed = new URLSearchParams(qs.slice(1));
    expect(parsed.get('upgrade')).toBe('max');
    expect(parsed.get('redirect')).toBe('/upgrade?ref=email');
  });

  it('encodes a billing interval with the upgrade', () => {
    const qs = buildAuthIntentQuery({
      upgrade: 'max',
      redirect: null,
      interval: 'year',
    });
    const parsed = new URLSearchParams(qs.slice(1));
    expect(parsed.get('upgrade')).toBe('max');
    expect(parsed.get('interval')).toBe('year');
  });

  it('encodes a perpetual license SKU', () => {
    const qs = buildAuthIntentQuery({ upgrade: null, license: 'pro', redirect: null });
    const parsed = new URLSearchParams(qs.slice(1));
    expect(parsed.get('license')).toBe('pro');
    expect(parsed.get('upgrade')).toBeNull();
  });
});

describe('readAuthIntent', () => {
  it('parses the upgrade and validates a same-origin redirect', () => {
    expect(readAuthIntent(reader({ upgrade: 'pro', redirect: '/upgrade' }))).toEqual({
      upgrade: 'pro',
      license: null,
      redirect: '/upgrade',
      interval: null,
    });
  });

  it('parses a buyable perpetual license SKU', () => {
    expect(readAuthIntent(reader({ license: 'pro' }))).toEqual({
      upgrade: null,
      license: 'pro',
      redirect: null,
      interval: null,
    });
  });

  it('drops leftover Agency and Enterprise perpetual buy hops', () => {
    expect(readAuthIntent(reader({ license: 'agency' }))).toEqual({
      upgrade: null,
      license: null,
      redirect: null,
      interval: null,
    });
    expect(readAuthIntent(reader({ license: 'enterprise' }))).toEqual({
      upgrade: null,
      license: null,
      redirect: null,
      interval: null,
    });
  });

  it('drops an off-origin redirect and an invalid upgrade', () => {
    expect(readAuthIntent(reader({ upgrade: 'bogus', redirect: '//evil.com' }))).toEqual({
      upgrade: null,
      license: null,
      redirect: null,
      interval: null,
    });
  });

  it('round-trips intent carried through an intermediate step', () => {
    // buildAuthIntentQuery (login) -> readAuthIntent (/mfa, /rotate-password)
    const qs = buildAuthIntentQuery({ upgrade: 'pro', redirect: '/upgrade?ref=email' });
    expect(readAuthIntent(new URLSearchParams(qs.slice(1)))).toEqual({
      upgrade: 'pro',
      license: null,
      redirect: '/upgrade?ref=email',
      interval: null,
    });
  });

  it('treats ?returnUrl= as the redirect dest when ?redirect= is absent', () => {
    expect(readAuthIntent(reader({ returnUrl: '/account/license' }))).toEqual({
      upgrade: null,
      license: null,
      redirect: '/account/license',
      interval: null,
    });
  });

  it('prefers ?redirect= over ?returnUrl=', () => {
    expect(readAuthIntent(reader({ redirect: '/account/license', returnUrl: '/welcome' }))).toEqual(
      {
        upgrade: null,
        license: null,
        redirect: '/account/license',
        interval: null,
      },
    );
  });
});
