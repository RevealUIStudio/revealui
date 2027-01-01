/**
 * GAP-256 admission waitlist I/O (PGlite).
 *
 * Covers enqueue and token rotation, claim lookups by token, conversion,
 * expiry of stale rows, and position estimates against a real in-memory
 * PostgreSQL. Only the SHA-256 of a claim token is ever stored.
 */

import { admissionWaitlist } from '@revealui/db/schema';
import { createTestDb, type TestDb } from '@revealui/db/testing';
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

import {
  enqueueAdmissionWaitlist,
  estimateAdmissionWaitlistPosition,
  expireStaleAdmissionWaitlist,
  getAdmissionWaitlistByToken,
  getAdmissionWaitlistByTokenAnyStatus,
  hashAdmissionToken,
  markAdmissionWaitlistConverted,
  maskAdmissionEmail,
} from '../admission-waitlist.js';

const DAY = 86_400_000;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

afterEach(async () => {
  await testDb.drizzle.execute(sql.raw('DELETE FROM "admission_waitlist"'));
});

describe('maskAdmissionEmail', () => {
  it('masks the local part and normalizes case', () => {
    expect(maskAdmissionEmail('  Alice@Example.com ')).toBe('a***@example.com');
  });

  it('returns *** when there is no local part', () => {
    expect(maskAdmissionEmail('@example.com')).toBe('***');
    expect(maskAdmissionEmail('no-at-sign')).toBe('***');
  });
});

describe('enqueueAdmissionWaitlist', () => {
  it('inserts a pending row with the token hash, never the raw token', async () => {
    const now = new Date('2026-09-01T00:00:00Z');
    const r = await enqueueAdmissionWaitlist({ email: ' New@Example.com ', snapshotId: null, now });
    expect(r.waitlistToken).toMatch(/^[0-9a-f]{64}$/);
    expect(r.positionEstimate).toBe(1);
    const [row] = await testDb.drizzle.select().from(admissionWaitlist);
    expect(row?.email).toBe('new@example.com');
    expect(row?.status).toBe('pending');
    expect(row?.tokenHash).toBe(hashAdmissionToken(r.waitlistToken));
    expect(row?.tokenHash).not.toBe(r.waitlistToken);
    expect(row?.modeAtEnqueue).toBe('waitlist');
    expect(row?.expiresAt?.getTime()).toBe(now.getTime() + 7 * DAY);
  });

  it('numbers later signups after earlier pending rows', async () => {
    await enqueueAdmissionWaitlist({ email: 'a@example.com', snapshotId: null });
    const second = await enqueueAdmissionWaitlist({ email: 'b@example.com', snapshotId: 'snap' });
    expect(second.positionEstimate).toBe(2);
  });

  it('rotates the token of an existing pending row and keeps its position', async () => {
    const first = await enqueueAdmissionWaitlist({ email: 'rot@example.com', snapshotId: null });
    const again = await enqueueAdmissionWaitlist({
      email: 'ROT@example.com',
      snapshotId: 'snap-2',
      modeAtEnqueue: 'lean',
      source: 'oauth',
    });
    expect(again.id).toBe(first.id);
    expect(again.positionEstimate).toBe(first.positionEstimate);
    expect(again.waitlistToken).not.toBe(first.waitlistToken);
    const rows = await testDb.drizzle.select().from(admissionWaitlist);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(hashAdmissionToken(again.waitlistToken));
    expect(rows[0]?.snapshotId).toBe('snap-2');
    expect(rows[0]?.source).toBe('oauth');
    expect(await getAdmissionWaitlistByToken(first.waitlistToken)).toBeNull();
  });
});

describe('getAdmissionWaitlistByToken', () => {
  it('returns null for empty tokens', async () => {
    expect(await getAdmissionWaitlistByToken('')).toBeNull();
    expect(await getAdmissionWaitlistByToken('   ')).toBeNull();
    expect(await getAdmissionWaitlistByTokenAnyStatus('')).toBeNull();
    expect(await getAdmissionWaitlistByTokenAnyStatus('  ')).toBeNull();
  });

  it('finds an active pending row by its raw token', async () => {
    const r = await enqueueAdmissionWaitlist({ email: 'find@example.com', snapshotId: null });
    const row = await getAdmissionWaitlistByToken(r.waitlistToken);
    expect(row?.id).toBe(r.id);
    expect(await getAdmissionWaitlistByToken('0'.repeat(64))).toBeNull();
  });

  it('does not return an expired pending row, but any-status lookup still finds it', async () => {
    const past = new Date(Date.now() - 30 * DAY);
    const r = await enqueueAdmissionWaitlist({
      email: 'old@example.com',
      snapshotId: null,
      now: past,
    });
    expect(await getAdmissionWaitlistByToken(r.waitlistToken)).toBeNull();
    expect((await getAdmissionWaitlistByTokenAnyStatus(r.waitlistToken))?.id).toBe(r.id);
  });

  it('does not return a converted row as claimable', async () => {
    const r = await enqueueAdmissionWaitlist({ email: 'done@example.com', snapshotId: null });
    await markAdmissionWaitlistConverted(r.id, new Date('2026-09-02T00:00:00Z'));
    expect(await getAdmissionWaitlistByToken(r.waitlistToken)).toBeNull();
    const anyStatusRow = await getAdmissionWaitlistByTokenAnyStatus(r.waitlistToken);
    expect(anyStatusRow?.status).toBe('converted');
    expect(anyStatusRow?.convertedAt?.toISOString()).toBe('2026-09-02T00:00:00.000Z');
  });

  it('marks converted with the current time by default', async () => {
    const r = await enqueueAdmissionWaitlist({ email: 'done2@example.com', snapshotId: null });
    await markAdmissionWaitlistConverted(r.id);
    const [row] = await testDb.drizzle
      .select()
      .from(admissionWaitlist)
      .where(eq(admissionWaitlist.id, r.id));
    expect(row?.status).toBe('converted');
  });
});

describe('expireStaleAdmissionWaitlist', () => {
  it('expires pending and invited rows past expiresAt and leaves the rest', async () => {
    const past = new Date(Date.now() - 30 * DAY);
    const stale = await enqueueAdmissionWaitlist({
      email: 'stale@example.com',
      snapshotId: null,
      now: past,
    });
    const invited = await enqueueAdmissionWaitlist({
      email: 'inv@example.com',
      snapshotId: null,
      now: past,
    });
    await testDb.drizzle
      .update(admissionWaitlist)
      .set({ status: 'invited' })
      .where(eq(admissionWaitlist.id, invited.id));
    const fresh = await enqueueAdmissionWaitlist({ email: 'fresh@example.com', snapshotId: null });
    const converted = await enqueueAdmissionWaitlist({
      email: 'conv@example.com',
      snapshotId: null,
      now: past,
    });
    await markAdmissionWaitlistConverted(converted.id);

    expect(await expireStaleAdmissionWaitlist()).toBe(2);
    const status = async (id: string) =>
      (await testDb.drizzle.select().from(admissionWaitlist).where(eq(admissionWaitlist.id, id)))[0]
        ?.status;
    expect(await status(stale.id)).toBe('expired');
    expect(await status(invited.id)).toBe('expired');
    expect(await status(fresh.id)).toBe('pending');
    expect(await status(converted.id)).toBe('converted');
  });
});

describe('estimateAdmissionWaitlistPosition', () => {
  it('returns the stored position when present', async () => {
    const r = await enqueueAdmissionWaitlist({ email: 'pos@example.com', snapshotId: null });
    expect(await estimateAdmissionWaitlistPosition(r.id)).toBe(1);
  });

  it('counts pending rows created up to this row when position is null', async () => {
    const a = await enqueueAdmissionWaitlist({
      email: 'p1@example.com',
      snapshotId: null,
      now: new Date('2026-09-01T00:00:00Z'),
    });
    const b = await enqueueAdmissionWaitlist({
      email: 'p2@example.com',
      snapshotId: null,
      now: new Date('2026-09-02T00:00:00Z'),
    });
    await testDb.drizzle.update(admissionWaitlist).set({ position: null });
    expect(await estimateAdmissionWaitlistPosition(a.id)).toBe(1);
    expect(await estimateAdmissionWaitlistPosition(b.id)).toBe(2);
  });

  it('returns null for an unknown id', async () => {
    expect(await estimateAdmissionWaitlistPosition('missing')).toBeNull();
  });

  it('returns null when the lookup fails', async () => {
    await testDb.drizzle.execute(
      sql.raw('ALTER TABLE "admission_waitlist" RENAME TO "admission_waitlist_hidden"'),
    );
    try {
      expect(await estimateAdmissionWaitlistPosition('any')).toBeNull();
    } finally {
      await testDb.drizzle.execute(
        sql.raw('ALTER TABLE "admission_waitlist_hidden" RENAME TO "admission_waitlist"'),
      );
    }
  });
});
