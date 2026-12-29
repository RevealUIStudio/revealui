/**
 * License Route  -  Edge Case Tests
 *
 * Supplements license.test.ts with:
 * - Generate schema: expiresInDays:0 fails positive(), expiresInDays:3651 fails max(3650)
 * - Generate schema: maxSites:0 fails positive(), maxSites:10001 fails max(10_000)
 * - Generate schema: domains array with 101 items fails max(100)
 * - Generate schema: customerId:'' fails min(1)
 * - Generate: REVEALUI_ADMIN_API_KEY not set → 401
 * - Generate: expiresInDays defaults to DEFAULT_MANUAL_MINT_DAYS (90) when not provided (GAP-287 PR-3)
 * - Generate: domains passed through to generateLicenseKey
 * - Verify: custom maxSites/maxUsers from JWT payload used over defaults
 * - Verify: DB throws during invalid-JWT status check → reason:invalid (fails open with logger.warn)
 * - Verify: \\n in public key env var is replaced with actual newline
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks  -  must come before imports
// ---------------------------------------------------------------------------

vi.mock('@revealui/core/features', () => ({
  getFeaturesForTier: vi.fn((tier: string) => ({
    ai: tier !== 'free',
    collaboration: tier !== 'free',
    analytics: tier === 'enterprise',
  })),
}));

const { mockLoggerWarn, mockLoggerError, mockLoggerInfo } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
  mockLoggerInfo: vi.fn(),
}));

vi.mock('@revealui/core/observability/logger', () => ({
  logger: { info: mockLoggerInfo, error: mockLoggerError, warn: mockLoggerWarn },
}));

vi.mock('@revealui/core/license', () => {
  // Mirror production normalizePem / readPemEnv / getPublicKeys (literal \n → real newline).
  // After #2017 the license routes call readPemEnv; a passthrough mock made
  // the PEM-unescape tests fail while production was still correct.
  const normalizePem = (raw: string) => raw.split('\\n').join('\n');
  const readPemEnv = (name: string, env: NodeJS.ProcessEnv = process.env) => {
    const raw = env[name];
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    return normalizePem(trimmed);
  };
  const getPublicKeys = () => {
    const keys: string[] = [];
    const current = process.env.REVEALUI_LICENSE_PUBLIC_KEY;
    if (current) keys.push(normalizePem(current));
    const next = process.env.REVEALUI_LICENSE_PUBLIC_KEY_NEXT;
    if (next) keys.push(normalizePem(next));
    return keys;
  };
  return {
    normalizePem,
    readPemEnv,
    getPublicKeys,
    coversRenewalBound: vi.fn(() => false),
    DEFAULT_MANUAL_MINT_DAYS: 90,
    validateLicenseKey: vi.fn(),
    generateLicenseKey: vi.fn(),
    readLicenseJti: vi.fn(async () => null),
  };
});

vi.mock('@revealui/core/license/mint-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/core/license/mint-client')>()),
  canMintLicense: vi.fn(() => Boolean(process.env.REVEALUI_LICENSE_PRIVATE_KEY?.trim())),
  mintConfigMissingMessage: vi.fn(() => 'REVEALUI_LICENSE_PRIVATE_KEY not configured'),
  mintLicenseKey: vi.fn().mockResolvedValue('generated.key'),
}));

vi.mock('@revealui/db/schema', () => ({
  licenses: { status: 'status', licenseKey: 'license_key' },
  accountMemberships: {
    accountId: 'account_id',
    userId: 'user_id',
    status: 'status',
  },
}));

vi.mock('../../lib/nudges/milestone-meters.js', () => ({
  recordMilestoneMeterFirstSafe: vi.fn(),
  LICENSE_KEY_FETCHED_METER_NAME: 'license_key_fetched',
}));

// Default DB mock  -  returns no rows
vi.mock('@revealui/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@revealui/db')>()),
  findLicenseOperation: vi.fn(async () => null),
  applyLicenseOperation: vi.fn(async (_db, input) => ({
    licenseKey: input.licenseKey,
    operation: input.descriptor ?? null,
  })),
  getClient: vi.fn(() => ({
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([]),
        })),
      })),
    })),
  })),
  isJtiRevoked: vi.fn(async () => false),
}));

import { validateLicenseKey } from '@revealui/core/license';
import { mintLicenseKey } from '@revealui/core/license/mint-client';
import { getClient } from '@revealui/db';
import { Hono } from 'hono';
import licenseApp from '../license.js';

const mockedValidate = vi.mocked(validateLicenseKey);
const mockedGenerate = vi.mocked(mintLicenseKey);

function createApp() {
  const app = new Hono();
  app.route('/', licenseApp);
  return app;
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return {
    method: 'POST',
    body: JSON.stringify(
      typeof body === 'object' && body !== null && 'customerId' in body
        ? { operationId: '12345678-1234-4123-8123-123456789012', ...body }
        : body,
    ),
    headers: { 'Content-Type': 'application/json', ...headers },
  };
}

const ADMIN_KEY = 'super-secret-admin-key';
const ADMIN_HEADER = { 'X-Admin-API-Key': ADMIN_KEY };

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  process.env.REVEALUI_ADMIN_API_KEY = ADMIN_KEY;
  process.env.REVEALUI_LICENSE_PRIVATE_KEY = 'priv-key';
  process.env.REVEALUI_LICENSE_PUBLIC_KEY = 'pub-key';
  mockedGenerate.mockResolvedValue('generated.key');
  mockedValidate.mockImplementation(async () => {
    const grant = mockedGenerate.mock.lastCall?.[0];
    return {
      tier: grant?.tier,
      customerId: grant?.customerId,
      jti: '12345678-1234-4123-8123-123456789012',
      perpetual: grant?.perpetual === true,
      exp: grant?.perpetual ? undefined : Math.floor(Date.now() / 1000) + 86400,
    } as never;
  });
  // Restore default getClient mock after clearAllMocks
  vi.mocked(getClient).mockReturnValue({
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([]),
        })),
      })),
    })),
  } as never);
});

// ---------------------------------------------------------------------------
// Tests  -  generate schema boundary validation
// ---------------------------------------------------------------------------

describe('POST /generate  -  expiresInDays schema boundaries', () => {
  it('returns 400 when expiresInDays is 0 (positive() requires > 0)', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc', expiresInDays: 0 }, ADMIN_HEADER),
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 when expiresInDays exceeds 3650 (max 10 years)', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc', expiresInDays: 3651 }, ADMIN_HEADER),
    );
    expect(res.status).toBe(400);
  });

  it('accepts expiresInDays at exactly 3650 (max boundary)', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc', expiresInDays: 3650 }, ADMIN_HEADER),
    );
    expect(res.status).toBe(201);
    // Route converts to seconds: 3650 * 24 * 60 * 60
    expect(mockedGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ expiresInSeconds: 3650 * 24 * 60 * 60 }),
    );
  });

  it('defaults expiresInDays to DEFAULT_MANUAL_MINT_DAYS (90) when not provided', async () => {
    const app = createApp();
    await app.request('/generate', post({ tier: 'pro', customerId: 'cus_abc' }, ADMIN_HEADER));

    // Route (GAP-287 PR-3): expiresInSeconds = (expiresInDays ?? DEFAULT_MANUAL_MINT_DAYS) * 86400
    expect(mockedGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ expiresInSeconds: 90 * 24 * 60 * 60 }),
    );
  });

  it('honors an explicit expiresInDays over the DEFAULT_MANUAL_MINT_DAYS default', async () => {
    const app = createApp();
    await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc', expiresInDays: 30 }, ADMIN_HEADER),
    );

    expect(mockedGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ expiresInSeconds: 30 * 24 * 60 * 60 }),
    );
  });
});

describe('POST /generate  -  maxSites and domains schema boundaries', () => {
  it('returns 400 when maxSites is 0 (positive() requires > 0)', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc', maxSites: 0 }, ADMIN_HEADER),
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 when maxSites exceeds 10_000', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc', maxSites: 10001 }, ADMIN_HEADER),
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 when customerId is an empty string', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'enterprise', customerId: '' }, ADMIN_HEADER),
    );
    expect(res.status).toBe(400);
  });

  it('returns 400 when domains array has more than 100 items', async () => {
    const app = createApp();
    const res = await app.request(
      '/generate',
      post(
        { tier: 'enterprise', customerId: 'cus_ent', domains: Array(101).fill('example.com') },
        ADMIN_HEADER,
      ),
    );
    expect(res.status).toBe(400);
  });

  it('passes domains to mintLicenseKey when provided', async () => {
    const app = createApp();
    await app.request(
      '/generate',
      post(
        { tier: 'enterprise', customerId: 'cus_ent', domains: ['example.com', 'app.example.com'] },
        ADMIN_HEADER,
      ),
    );

    expect(mockedGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ domains: ['example.com', 'app.example.com'] }),
    );
  });
});

describe('POST /generate  -  admin key not configured', () => {
  it('returns 401 when REVEALUI_ADMIN_API_KEY is not set in env', async () => {
    delete process.env.REVEALUI_ADMIN_API_KEY;
    const app = createApp();
    const res = await app.request(
      '/generate',
      post({ tier: 'pro', customerId: 'cus_abc' }, ADMIN_HEADER),
    );
    // Route: if (!(expectedKey && apiKey)) → 401 (expectedKey is falsy)
    expect(res.status).toBe(401);
  });

  it('calls logger.info when license is successfully generated', async () => {
    const app = createApp();
    await app.request(
      '/generate',
      post({ tier: 'enterprise', customerId: 'cus_ent' }, ADMIN_HEADER),
    );

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      'License key generated',
      expect.objectContaining({ tier: 'enterprise', customerId: 'cus_ent' }),
    );
  });
});

// ---------------------------------------------------------------------------
// Tests  -  verify endpoint edge cases
// ---------------------------------------------------------------------------

describe('POST /verify  -  custom maxSites/maxUsers from JWT payload', () => {
  it('upgrades legacy maxSites and maxUsers claims to current plan limits', async () => {
    mockedValidate.mockResolvedValue({
      tier: 'pro',
      customerId: 'cus_abc',
      maxSites: 3,
      maxUsers: 10,
      exp: Math.floor(Date.now() / 1000) + 86400,
    } as never);

    const app = createApp();
    const res = await app.request('/verify', post({ licenseKey: 'valid.tok' }));
    const body = (await res.json()) as Record<string, unknown>;

    // Existing keys remain valid and receive the current Pro limits.
    expect(body.valid).toBe(true);
    expect(body.maxSites).toBeNull();
    expect(body.maxUsers).toBeNull();
    expect(body.limits).toMatchObject({
      rootDomains: 1,
      subdomains: null,
      pages: null,
      teamSeats: null,
      extraRootDomainsAllowed: false,
    });
  });
});

describe('POST /verify  -  DB throws during invalid-JWT status check', () => {
  it('falls through to reason:invalid and calls logger.warn when DB throws on invalid JWT check', async () => {
    // JWT is invalid (validateLicenseKey returns null), then DB check for status also throws.
    // Route catches error, logs warn, and falls through to reason:'invalid'.
    mockedValidate.mockResolvedValue(null as never);
    vi.mocked(getClient).mockReturnValueOnce({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.reject(new Error('DB connection lost')),
          }),
        }),
      }),
    } as never);

    const app = createApp();
    const res = await app.request('/verify', post({ licenseKey: 'bad.jwt.token' }));
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.valid).toBe(false);
    expect(body.reason).toBe('invalid'); // DB warn path  -  falls through to default
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to check DB license status'),
    );
  });
});

describe('POST /verify  -  public key \\n handling', () => {
  it('replaces literal \\\\n with newline in public key env var before calling validateLicenseKey', async () => {
    // Env vars from secrets managers often store newlines as the literal string '\\n'
    // Route: getPublicKeys() normalizes current (+ optional NEXT) then passes the list.
    process.env.REVEALUI_LICENSE_PUBLIC_KEY = 'BEGIN KEY\\nsome-key-data\\nEND KEY';
    delete process.env.REVEALUI_LICENSE_PUBLIC_KEY_NEXT;
    mockedValidate.mockResolvedValue({
      tier: 'pro',
      customerId: 'cus_123',
      exp: Math.floor(Date.now() / 1000) + 86400,
    } as never);

    const app = createApp();
    await app.request('/verify', post({ licenseKey: 'tok' }));

    // validateLicenseKey receives the ordered public-key list (current only here)
    expect(mockedValidate).toHaveBeenCalledWith('tok', ['BEGIN KEY\nsome-key-data\nEND KEY']);
  });
});
