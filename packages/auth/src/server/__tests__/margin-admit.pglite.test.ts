/**
 * GAP-256 free intake admission and free signup entitlement (PGlite).
 *
 * Exercises the I/O wrapper in margin-admit.ts against a real in-memory
 * PostgreSQL: snapshot reads, waitlist enqueue, fail-open paths, personal
 * account provisioning and the free entitlement written at signup.
 */

import {
  accountEntitlements,
  accountMemberships,
  accounts,
  admissionWaitlist,
  marginSnapshots,
} from '@revealui/db/schema';
import { createTestDb, seedTestUser, type TestDb } from '@revealui/db/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: TestDb;

vi.mock('@revealui/db/client', () => ({
  getClient: () => testDb.drizzle,
}));
vi.mock('@revealui/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@revealui/db')>();
  return { ...actual, getClient: () => testDb.drizzle };
});
vi.mock('@revealui/core/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { hashAdmissionToken } from '../admission-waitlist.js';
import {
  admitFreeIntake,
  ensureFreeSignupEntitlement,
  OPEN_FREE_LIMITS,
  provisionHostedPersonalAccount,
} from '../margin-admit.js';

const enforceEnv = {
  MARGIN_GOVERNOR_ENABLED: 'true',
  MARGIN_GOVERNOR_SHADOW: 'false',
} as NodeJS.ProcessEnv;

let snapSeq = 0;
async function addSnapshot(mode: string, computedAt = new Date()) {
  snapSeq += 1;
  await testDb.drizzle.insert(marginSnapshots).values({
    id: `snap-${snapSeq}`,
    periodDate: `2026-01-${String(snapSeq).padStart(2, '0')}`,
    mode: mode as 'open',
    computedAt,
  });
}

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
  vi.unstubAllEnvs();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const t of [
    'admission_waitlist',
    'margin_snapshots',
    'account_entitlements',
    'account_memberships',
    'accounts',
    'users',
  ]) {
    await testDb.drizzle.execute(sql.raw(`DELETE FROM "${t}"`));
  }
});

describe('OPEN_FREE_LIMITS', () => {
  it('matches the locked Free plan (3 sites, no public agent quota)', () => {
    expect(OPEN_FREE_LIMITS).toEqual({ maxSites: 3, maxAgentTasks: 0 });
  });
});

describe('admitFreeIntake', () => {
  it('admits with open limits when the governor is disabled', async () => {
    const r = await admitFreeIntake({
      channel: 'free_signup',
      deploymentMode: 'hosted',
      env: {} as NodeJS.ProcessEnv,
    });
    expect(r.decision).toBe('admit');
    expect(r.flags.enabled).toBe(false);
  });

  it('admits on Forge deployments even in enforced waitlist mode', async () => {
    await addSnapshot('waitlist');
    const r = await admitFreeIntake({
      channel: 'free_signup',
      email: 'forge@example.com',
      env: { ...enforceEnv, REVEALUI_DEPLOYMENT_MODE: 'forge' } as NodeJS.ProcessEnv,
    });
    expect(r.decision).toBe('admit');
    expect(r.reason).toBe('forge_deployment');
  });

  it('detects hosted mode from REVEALUI_LICENSE_PRIVATE_KEY and unknown explicit modes', async () => {
    const keyed = await admitFreeIntake({
      channel: 'free_signup',
      env: { REVEALUI_LICENSE_PRIVATE_KEY: 'x' } as NodeJS.ProcessEnv,
    });
    expect(keyed.decision).toBe('admit');
    const unknown = await admitFreeIntake({
      channel: 'free_signup',
      env: { REVEALUI_DEPLOYMENT_MODE: 'something' } as NodeJS.ProcessEnv,
    });
    expect(unknown.decision).toBe('admit');
    const explicitHosted = await admitFreeIntake({
      channel: 'free_signup',
      env: { REVEALUI_DEPLOYMENT_MODE: 'hosted' } as NodeJS.ProcessEnv,
    });
    expect(explicitHosted.decision).toBe('admit');
  });

  it('enqueues the email on the admission waitlist and returns the raw token once', async () => {
    await addSnapshot('waitlist');
    const r = await admitFreeIntake({
      channel: 'free_signup',
      email: '  Wait@Example.com ',
      deploymentMode: 'hosted',
      env: enforceEnv,
    });
    expect(r.decision).toBe('waitlist');
    expect(r.waitlistToken).toMatch(/^[0-9a-f]{64}$/);
    const rows = await testDb.drizzle.select().from(admissionWaitlist);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.email).toBe('wait@example.com');
    expect(rows[0]?.tokenHash).toBe(hashAdmissionToken(r.waitlistToken ?? ''));
    expect(rows[0]?.source).toBe('free_signup');
  });

  it('uses the caller source tag when one is given', async () => {
    await addSnapshot('waitlist');
    await admitFreeIntake({
      channel: 'free_signup',
      email: 'src@example.com',
      deploymentMode: 'hosted',
      source: 'oauth_google',
      env: enforceEnv,
    });
    const [row] = await testDb.drizzle.select().from(admissionWaitlist);
    expect(row?.source).toBe('oauth_google');
  });

  it('fails open to admit when a waitlist decision has no email', async () => {
    await addSnapshot('waitlist');
    const r = await admitFreeIntake({
      channel: 'free_signup',
      deploymentMode: 'hosted',
      env: enforceEnv,
    });
    expect(r.decision).toBe('admit');
    expect(r.reason).toBe('waitlist_missing_email');
    expect(await testDb.drizzle.select().from(admissionWaitlist)).toHaveLength(0);
  });

  it('fails open to admit when the waitlist enqueue fails', async () => {
    await addSnapshot('waitlist');
    await testDb.drizzle.execute(
      sql.raw('ALTER TABLE "admission_waitlist" RENAME TO "admission_waitlist_hidden"'),
    );
    try {
      const r = await admitFreeIntake({
        channel: 'free_signup',
        email: 'broken@example.com',
        deploymentMode: 'hosted',
        env: enforceEnv,
      });
      expect(r.decision).toBe('admit');
      expect(r.reason).toBe('waitlist_enqueue_failed');
    } finally {
      await testDb.drizzle.execute(
        sql.raw('ALTER TABLE "admission_waitlist_hidden" RENAME TO "admission_waitlist"'),
      );
    }
  });

  it('fails open when the snapshot table cannot be read', async () => {
    await testDb.drizzle.execute(
      sql.raw('ALTER TABLE "margin_snapshots" RENAME TO "margin_snapshots_hidden"'),
    );
    try {
      const r = await admitFreeIntake({
        channel: 'free_signup',
        email: 'nosnap@example.com',
        deploymentMode: 'hosted',
        env: enforceEnv,
      });
      expect(r.decision).toBe('admit');
    } finally {
      await testDb.drizzle.execute(
        sql.raw('ALTER TABLE "margin_snapshots_hidden" RENAME TO "margin_snapshots"'),
      );
    }
  });

  it('treats an unknown snapshot mode as no snapshot', async () => {
    await testDb.drizzle
      .execute(
        sql.raw(
          "INSERT INTO margin_snapshots (id, period_date, mode, computed_at) VALUES ('snap-bad', '2026-02-01', 'bogus', now())",
        ),
      )
      .catch(() => undefined);
    const r = await admitFreeIntake({
      channel: 'free_signup',
      deploymentMode: 'hosted',
      env: enforceEnv,
    });
    expect(r.decision).toBe('admit');
  });

  it('accepts lean mode and custom or invalid LEAN_FREE_MAX_AGENT_TASKS', async () => {
    await addSnapshot('lean');
    for (const raw of ['100', 'abc', '-5', '']) {
      const r = await admitFreeIntake({
        channel: 'free_signup',
        deploymentMode: 'hosted',
        env: { ...enforceEnv, LEAN_FREE_MAX_AGENT_TASKS: raw } as NodeJS.ProcessEnv,
      });
      expect(r.decision).toBe('admit');
    }
  });

  it('uses process.env when no env is passed', async () => {
    const r = await admitFreeIntake({ channel: 'free_signup', deploymentMode: 'hosted' });
    expect(r.decision).toBe('admit');
  });
});

describe('provisionHostedPersonalAccount', () => {
  it('skips on non-hosted deployments', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const user = await seedTestUser(testDb.drizzle);
    const r = await provisionHostedPersonalAccount({ userId: user.id, displayName: 'A' });
    expect(r).toEqual({ skipped: true, reason: 'not_hosted' });
  });

  it('creates an account and owner membership on hosted, then returns it again', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const user = await seedTestUser(testDb.drizzle);
    const first = await provisionHostedPersonalAccount({ userId: user.id, displayName: '' });
    expect('accountId' in first).toBe(true);
    const second = await provisionHostedPersonalAccount({ userId: user.id, displayName: 'A' });
    expect(second).toEqual(first);
    expect(await testDb.drizzle.select().from(accounts)).toHaveLength(1);
    const members = await testDb.drizzle.select().from(accountMemberships);
    expect(members).toHaveLength(1);
    expect(members[0]?.role).toBe('owner');
  });
});

describe('ensureFreeSignupEntitlement', () => {
  it('skips on non-hosted deployments', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'forge');
    const user = await seedTestUser(testDb.drizzle);
    const r = await ensureFreeSignupEntitlement({
      userId: user.id,
      cohortLimits: OPEN_FREE_LIMITS,
    });
    expect(r).toEqual({ skipped: true, reason: 'not_hosted' });
  });

  it('writes a free signup entitlement with the locked Free limits', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const user = await seedTestUser(testDb.drizzle);
    const r = await ensureFreeSignupEntitlement({
      userId: user.id,
      cohortLimits: OPEN_FREE_LIMITS,
      displayName: 'Free User',
    });
    expect('accountId' in r).toBe(true);
    const [row] = await testDb.drizzle.select().from(accountEntitlements);
    expect(row?.tier).toBe('free');
    expect(row?.source).toBe('signup');
    expect(row?.limits).toMatchObject({
      maxSites: 3,
      maxRootDomains: 1,
      maxSubdomains: 2,
      maxPages: 10,
      maxAgentTasks: 0,
    });
  });

  it('preserves an existing free entitlement instead of rewriting its limits', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const user = await seedTestUser(testDb.drizzle);
    const first = await ensureFreeSignupEntitlement({
      userId: user.id,
      cohortLimits: OPEN_FREE_LIMITS,
    });
    await testDb.drizzle
      .update(accountEntitlements)
      .set({ limits: { maxSites: 7 } })
      .where(eq(accountEntitlements.accountId, (first as { accountId: string }).accountId));
    await ensureFreeSignupEntitlement({ userId: user.id, cohortLimits: OPEN_FREE_LIMITS });
    const [row] = await testDb.drizzle.select().from(accountEntitlements);
    expect(row?.limits).toEqual({ maxSites: 7 });
  });

  it('never overwrites a paid Stripe entitlement', async () => {
    vi.stubEnv('REVEALUI_DEPLOYMENT_MODE', 'hosted');
    const user = await seedTestUser(testDb.drizzle);
    const acct = await provisionHostedPersonalAccount({ userId: user.id, displayName: 'P' });
    const accountId = (acct as { accountId: string }).accountId;
    await testDb.drizzle.insert(accountEntitlements).values({
      accountId,
      planId: 'pro',
      tier: 'pro',
      status: 'active',
      source: 'stripe',
    });
    const r = await ensureFreeSignupEntitlement({
      userId: user.id,
      cohortLimits: OPEN_FREE_LIMITS,
    });
    expect(r).toEqual({ accountId });
    const [row] = await testDb.drizzle.select().from(accountEntitlements);
    expect(row?.tier).toBe('pro');
  });
});
