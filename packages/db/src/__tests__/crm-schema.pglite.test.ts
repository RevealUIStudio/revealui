/**
 * Storage contract for the operator-only Studio CRM tables (migration 0055).
 *
 * Runs against the real migration SQL via PGlite. Stage and activity kind
 * vocabularies, the activity parent rule, lowercase email, and the partial
 * unique indexes on the CMS prep columns are database constraints.
 * Synthetic values only.
 */

import { createTestDb, seedTestUser, type TestDb } from '@revealui/db/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CRM_ACTIVITY_KINDS,
  CRM_DEAL_STAGES,
  crmActivities,
  crmContacts,
  crmDeals,
  crmOrganizations,
} from '../schema/crm.js';

let testDb: TestDb;
let userId = '';
let organizationId = '';
let contactId = '';
let dealId = '';

function causeMessage(err: unknown): string {
  if (err instanceof Error && err.cause instanceof Error) return err.cause.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

async function expectConstraint(run: () => Promise<unknown>, constraint: string): Promise<void> {
  try {
    await run();
  } catch (err) {
    expect(causeMessage(err)).toContain(constraint);
    return;
  }
  throw new Error(`expected constraint ${constraint}`);
}

beforeAll(async () => {
  testDb = await createTestDb();
  const user = await seedTestUser(testDb.drizzle, { name: 'Demo Operator' });
  userId = user.id;
  const [org] = await testDb.drizzle
    .insert(crmOrganizations)
    .values({ name: 'Example Agency Client', domain: 'example.invalid' })
    .returning();
  organizationId = org?.id ?? '';
  const [contact] = await testDb.drizzle
    .insert(crmContacts)
    .values({ organizationId, displayName: 'Demo Buyer', email: 'buyer@example.invalid' })
    .returning();
  contactId = contact?.id ?? '';
  const [deal] = await testDb.drizzle
    .insert(crmDeals)
    .values({ organizationId, primaryContactId: contactId, title: 'Demo Pilot', ownerId: userId })
    .returning();
  dealId = deal?.id ?? '';
});

afterAll(async () => {
  await testDb.close();
});

describe('crm tables (migration 0055)', () => {
  it('applies the migration with defaults for a new deal', async () => {
    const [deal] = await testDb.drizzle.select().from(crmDeals).where(eq(crmDeals.id, dealId));
    expect(deal?.stage).toBe('lead');
    expect(deal?.stageChangedAt).toBeInstanceOf(Date);
    expect(deal?.archivedAt).toBeNull();
    expect(deal?.consultationBookingId).toBeNull();
  });

  it('accepts every declared stage and rejects any other', async () => {
    for (const stage of CRM_DEAL_STAGES) {
      await testDb.drizzle.insert(crmDeals).values({ title: `Demo ${stage}`, stage });
    }
    await expectConstraint(
      () => testDb.drizzle.insert(crmDeals).values({ title: 'Demo Bad Stage', stage: 'won' }),
      'crm_deals_stage_check',
    );
  });

  it('rejects a negative amount', async () => {
    await expectConstraint(
      () => testDb.drizzle.insert(crmDeals).values({ title: 'Demo Amount', amountCents: -1 }),
      'crm_deals_amount_cents_check',
    );
  });

  it('accepts every declared activity kind and rejects any other', async () => {
    for (const kind of CRM_ACTIVITY_KINDS) {
      await testDb.drizzle.insert(crmActivities).values({ kind, dealId, authorId: userId });
    }
    await expectConstraint(
      () => testDb.drizzle.insert(crmActivities).values({ kind: 'email_sent', dealId }),
      'crm_activities_kind_check',
    );
  });

  it('rejects an orphan activity with no deal, contact or organization', async () => {
    await expectConstraint(
      () => testDb.drizzle.insert(crmActivities).values({ kind: 'note', body: 'Orphan note' }),
      'crm_activities_parent_check',
    );
  });

  it('rejects a contact email that is not lowercased and a duplicate email', async () => {
    await expectConstraint(
      () =>
        testDb.drizzle
          .insert(crmContacts)
          .values({ displayName: 'Demo Mixed Case', email: 'Mixed@Example.invalid' }),
      'crm_contacts_email_lowercase_check',
    );
    await expectConstraint(
      () =>
        testDb.drizzle
          .insert(crmContacts)
          .values({ displayName: 'Demo Duplicate', email: 'buyer@example.invalid' }),
      'crm_contacts_email_unique',
    );
    await testDb.drizzle
      .insert(crmContacts)
      .values([{ displayName: 'Demo No Email One' }, { displayName: 'Demo No Email Two' }]);
  });

  it('keeps consultation_booking_id unique when set and allows many nulls', async () => {
    await testDb.drizzle
      .insert(crmDeals)
      .values([{ title: 'Demo Null A' }, { title: 'Demo Null B' }]);
    await testDb.drizzle
      .insert(crmDeals)
      .values({ title: 'Demo Booking', consultationBookingId: 'demo-booking-1' });
    await expectConstraint(
      () =>
        testDb.drizzle
          .insert(crmDeals)
          .values({ title: 'Demo Booking Again', consultationBookingId: 'demo-booking-1' }),
      'crm_deals_consultation_booking_id_unique',
    );
  });

  it('keeps external_ref unique when set and allows many nulls', async () => {
    await testDb.drizzle.insert(crmActivities).values([
      { kind: 'note', contactId },
      { kind: 'note', contactId },
    ]);
    await testDb.drizzle
      .insert(crmActivities)
      .values({ kind: 'note', contactId, externalRef: 'demo-intake-ref-1' });
    await expectConstraint(
      () =>
        testDb.drizzle
          .insert(crmActivities)
          .values({ kind: 'note', organizationId, externalRef: 'demo-intake-ref-1' }),
      'crm_activities_external_ref_unique',
    );
  });

  it('stores loose CMS prep values without foreign keys', async () => {
    const [deal] = await testDb.drizzle
      .insert(crmDeals)
      .values({
        title: 'Demo Attribution',
        source: 'marketing-form',
        sourceRef: '/pricing',
        attribution: { utmSource: 'newsletter', landingPath: '/pricing' },
        linkedSiteId: 'site-that-does-not-exist',
      })
      .returning();
    expect(deal?.linkedSiteId).toBe('site-that-does-not-exist');
    expect(deal?.attribution).toEqual({ utmSource: 'newsletter', landingPath: '/pricing' });
  });

  it('cascades activities from a deleted deal and nulls deal links to a deleted organization', async () => {
    const [org] = await testDb.drizzle
      .insert(crmOrganizations)
      .values({ name: 'Example Cascade Org' })
      .returning();
    const [deal] = await testDb.drizzle
      .insert(crmDeals)
      .values({ title: 'Demo Cascade', organizationId: org?.id })
      .returning();
    const dealRowId = deal?.id ?? '';
    await testDb.drizzle.insert(crmActivities).values({ kind: 'note', dealId: dealRowId });
    await testDb.drizzle.delete(crmOrganizations).where(eq(crmOrganizations.id, org?.id ?? ''));
    const [afterOrg] = await testDb.drizzle
      .select()
      .from(crmDeals)
      .where(eq(crmDeals.id, dealRowId));
    expect(afterOrg?.organizationId).toBeNull();
    await testDb.drizzle.delete(crmDeals).where(eq(crmDeals.id, dealRowId));
    const left = await testDb.drizzle
      .select()
      .from(crmActivities)
      .where(eq(crmActivities.dealId, dealRowId));
    expect(left).toHaveLength(0);
  });
});
