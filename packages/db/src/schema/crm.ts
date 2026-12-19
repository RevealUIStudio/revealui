/**
 * Studio CRM Schema (operator-only MVP)
 *
 * Private pipeline records for the single platform operator. Code is public,
 * data is private: no seed, fixture or migration in this repo carries a real
 * prospect or client record.
 *
 * Tables:
 * - crmOrganizations: companies or groups a deal belongs to
 * - crmContacts: people at an organization (never auth users)
 * - crmDeals: one pipeline opportunity with a stage and a next action
 * - crmActivities: append-only notes, calls, meetings and stage changes
 *
 * MVP rules:
 * - No account or tenant scoping and no composite account keys.
 * - Soft archive through archived_at; no hard delete path.
 * - Stage is text with a CHECK constraint, not a Postgres enum.
 * - CMS connection prep columns on crm_deals are loose text or jsonb
 *   references with no foreign keys to sites, pages or posts.
 */

import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './users.js';

/** Pipeline stages, in pipeline order. Labels live in the UI. */
export const CRM_DEAL_STAGES = [
  'lead',
  'consultation',
  'pilot',
  'launch',
  'care',
  'closed_won',
  'closed_lost',
  'parked',
] as const;

/** Activity kinds. A stage move writes one stage_change row. */
export const CRM_ACTIVITY_KINDS = [
  'note',
  'call',
  'email_logged',
  'meeting',
  'stage_change',
] as const;

// =============================================================================
// Organizations
// =============================================================================

export const crmOrganizations = pgTable(
  'crm_organizations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    domain: text('domain'),
    notes: text('notes'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [index('crm_organizations_name_idx').on(table.name)],
);

export type CrmOrganization = typeof crmOrganizations.$inferSelect;
export type NewCrmOrganization = typeof crmOrganizations.$inferInsert;

// =============================================================================
// Contacts
// =============================================================================

export const crmContacts = pgTable(
  'crm_contacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').references(() => crmOrganizations.id, {
      onDelete: 'set null',
    }),
    displayName: text('display_name').notNull(),
    /** Stored lowercased (CHECK below), so the plain unique index is case-insensitive. */
    email: text('email'),
    title: text('title'),
    source: text('source'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index('crm_contacts_organization_id_idx').on(table.organizationId),
    uniqueIndex('crm_contacts_email_unique').on(table.email),
    check('crm_contacts_email_lowercase_check', sql`email IS NULL OR email = lower(email)`),
  ],
);

export type CrmContact = typeof crmContacts.$inferSelect;
export type NewCrmContact = typeof crmContacts.$inferInsert;

// =============================================================================
// Deals
// =============================================================================

export const crmDeals = pgTable(
  'crm_deals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizationId: uuid('organization_id').references(() => crmOrganizations.id, {
      onDelete: 'set null',
    }),
    primaryContactId: uuid('primary_contact_id').references(() => crmContacts.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    stage: text('stage').notNull().default('lead'),
    stageChangedAt: timestamp('stage_changed_at', { withTimezone: true }).notNull().defaultNow(),
    ownerId: text('owner_id').references(() => users.id, { onDelete: 'set null' }),
    /** Entered by hand; there is no price list in the schema. */
    amountCents: integer('amount_cents'),
    closedReason: text('closed_reason'),
    nextActionAt: timestamp('next_action_at', { withTimezone: true }),
    nextActionNote: text('next_action_note'),
    /** Short vocabulary, for example marketing-form, agency-form, warm-intro, manual. */
    source: text('source'),

    // CMS connection prep (loose references, no foreign keys).
    /** Landing path without query string, or a post slug. */
    sourceRef: text('source_ref'),
    /** Contract-validated allowlist of short attribution strings. */
    attribution: jsonb('attribution'),
    /** Consultation booking id from site settings; one deal per booking. */
    consultationBookingId: text('consultation_booking_id'),
    /** Reserved for a later read-only linked site view. */
    linkedSiteId: text('linked_site_id'),

    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date()),
  },
  (table) => [
    index('crm_deals_stage_idx').on(table.stage),
    index('crm_deals_owner_id_idx').on(table.ownerId),
    index('crm_deals_next_action_at_idx').on(table.nextActionAt),
    uniqueIndex('crm_deals_consultation_booking_id_unique')
      .on(table.consultationBookingId)
      .where(sql`${table.consultationBookingId} IS NOT NULL`),
    check(
      'crm_deals_stage_check',
      sql`stage IN ('lead', 'consultation', 'pilot', 'launch', 'care', 'closed_won', 'closed_lost', 'parked')`,
    ),
    check('crm_deals_amount_cents_check', sql`amount_cents IS NULL OR amount_cents >= 0`),
  ],
);

export type CrmDeal = typeof crmDeals.$inferSelect;
export type NewCrmDeal = typeof crmDeals.$inferInsert;

// =============================================================================
// Activities
// =============================================================================

export const crmActivities = pgTable(
  'crm_activities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    dealId: uuid('deal_id').references(() => crmDeals.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id').references(() => crmContacts.id, { onDelete: 'cascade' }),
    organizationId: uuid('organization_id').references(() => crmOrganizations.id, {
      onDelete: 'set null',
    }),
    body: text('body'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    authorId: text('author_id').references(() => users.id, { onDelete: 'set null' }),
    /** Idempotency key for system-created activities. */
    externalRef: text('external_ref'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('crm_activities_deal_id_idx').on(table.dealId),
    index('crm_activities_contact_id_idx').on(table.contactId),
    uniqueIndex('crm_activities_external_ref_unique')
      .on(table.externalRef)
      .where(sql`${table.externalRef} IS NOT NULL`),
    check(
      'crm_activities_kind_check',
      sql`kind IN ('note', 'call', 'email_logged', 'meeting', 'stage_change')`,
    ),
    check(
      'crm_activities_parent_check',
      sql`deal_id IS NOT NULL OR contact_id IS NOT NULL OR organization_id IS NOT NULL`,
    ),
  ],
);

export type CrmActivity = typeof crmActivities.$inferSelect;
export type NewCrmActivity = typeof crmActivities.$inferInsert;
