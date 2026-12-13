/**
 * Studio CRM Entity Contracts (operator-only MVP)
 *
 * Organizations, contacts, deals and activities for the platform operator's
 * private pipeline. Mirrors packages/db/src/schema/crm.ts.
 *
 * Business Rules:
 * - A contact is never an auth user and never receives mail from the CRM.
 * - Contact email is stored lowercased (the database CHECK enforces it).
 * - Deal stage is one of CRM_DEAL_STAGES; closed_lost requires a reason.
 * - An activity belongs to at least one of a deal, a contact or an
 *   organization; activities are append-only by convention.
 * - Attribution is a strict allowlist of short strings: no IP address,
 *   user agent or raw referrer URL is ever accepted.
 */

import { z } from 'zod/v4';

// =============================================================================
// Constants
// =============================================================================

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

export const CRM_TERMINAL_STAGES = ['closed_won', 'closed_lost'] as const;

export const CRM_ACTIVITY_KINDS = [
  'note',
  'call',
  'email_logged',
  'meeting',
  'stage_change',
] as const;

export const CRM_LIMITS = {
  MAX_NAME_LENGTH: 200,
  MAX_DOMAIN_LENGTH: 253,
  MAX_NOTES_LENGTH: 5000,
  MAX_EMAIL_LENGTH: 254,
  MAX_TITLE_LENGTH: 200,
  MAX_SOURCE_LENGTH: 64,
  MAX_REASON_LENGTH: 1000,
  MAX_NEXT_ACTION_NOTE_LENGTH: 1000,
  /** Matches the public inquiry message limit. */
  MAX_BODY_LENGTH: 5000,
  MAX_SOURCE_REF_LENGTH: 200,
  MAX_ATTRIBUTION_VALUE_LENGTH: 100,
  MAX_REF_LENGTH: 200,
} as const;

// =============================================================================
// Enums
// =============================================================================

export const CrmDealStageSchema = z.enum(CRM_DEAL_STAGES);
export type CrmDealStage = z.infer<typeof CrmDealStageSchema>;

export const CrmActivityKindSchema = z.enum(CRM_ACTIVITY_KINDS);
export type CrmActivityKind = z.infer<typeof CrmActivityKindSchema>;

// =============================================================================
// Helpers (no regex)
// =============================================================================

function isHostChar(char: string): boolean {
  return (
    (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-' || char === '.'
  );
}

/** A bare lowercase hostname: letters, digits, dots and hyphens only. */
export function isPlainHost(value: string): boolean {
  if (value.length === 0 || value.startsWith('.') || value.endsWith('.')) return false;
  for (const char of value) {
    if (!isHostChar(char)) return false;
  }
  return true;
}

/** A path or slug with no query string, fragment or whitespace. */
export function isPlainRef(value: string): boolean {
  for (const char of value) {
    if (char === '?' || char === '#' || char.trim() === '') return false;
  }
  return true;
}

const shortText = (max: number) => z.string().trim().min(1).max(max);

const plainRef = z
  .string()
  .trim()
  .min(1)
  .max(CRM_LIMITS.MAX_SOURCE_REF_LENGTH)
  .refine(isPlainRef, 'Must not contain a query string, fragment or spaces');

// =============================================================================
// Attribution (strict allowlist)
// =============================================================================

export const CrmAttributionSchema = z.strictObject({
  utmSource: shortText(CRM_LIMITS.MAX_ATTRIBUTION_VALUE_LENGTH).optional(),
  utmMedium: shortText(CRM_LIMITS.MAX_ATTRIBUTION_VALUE_LENGTH).optional(),
  utmCampaign: shortText(CRM_LIMITS.MAX_ATTRIBUTION_VALUE_LENGTH).optional(),
  referrerHost: z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(CRM_LIMITS.MAX_DOMAIN_LENGTH)
    .refine(isPlainHost, 'Must be a bare hostname, not a URL')
    .optional(),
  landingPath: plainRef
    .refine((value) => value.startsWith('/'), 'Must be a path starting with /')
    .optional(),
});
export type CrmAttribution = z.infer<typeof CrmAttributionSchema>;

// =============================================================================
// Organization
// =============================================================================

export const CrmOrganizationObjectSchema = z.object({
  id: z.uuid(),
  name: shortText(CRM_LIMITS.MAX_NAME_LENGTH),
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .max(CRM_LIMITS.MAX_DOMAIN_LENGTH)
    .refine(isPlainHost, 'Must be a bare domain')
    .nullable()
    .optional(),
  notes: z.string().max(CRM_LIMITS.MAX_NOTES_LENGTH).nullable().optional(),
  archivedAt: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const CrmOrganizationSchema = CrmOrganizationObjectSchema;
export type CrmOrganization = z.infer<typeof CrmOrganizationSchema>;

export const CrmOrganizationInsertSchema = CrmOrganizationObjectSchema.omit({
  id: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
});
export type CrmOrganizationInsert = z.infer<typeof CrmOrganizationInsertSchema>;

// =============================================================================
// Contact
// =============================================================================

export const CrmContactObjectSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid().nullable().optional(),
  displayName: shortText(CRM_LIMITS.MAX_NAME_LENGTH),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email('Enter a valid email address')
    .max(CRM_LIMITS.MAX_EMAIL_LENGTH)
    .nullable()
    .optional(),
  title: z.string().trim().max(CRM_LIMITS.MAX_TITLE_LENGTH).nullable().optional(),
  source: z.string().trim().max(CRM_LIMITS.MAX_SOURCE_LENGTH).nullable().optional(),
  archivedAt: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const CrmContactSchema = CrmContactObjectSchema;
export type CrmContact = z.infer<typeof CrmContactSchema>;

export const CrmContactInsertSchema = CrmContactObjectSchema.omit({
  id: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
});
export type CrmContactInsert = z.infer<typeof CrmContactInsertSchema>;

// =============================================================================
// Deal
// =============================================================================

export const CrmDealObjectSchema = z.object({
  id: z.uuid(),
  organizationId: z.uuid().nullable().optional(),
  primaryContactId: z.uuid().nullable().optional(),
  title: shortText(CRM_LIMITS.MAX_TITLE_LENGTH),
  stage: CrmDealStageSchema.default('lead'),
  stageChangedAt: z.date(),
  ownerId: z.string().min(1).nullable().optional(),
  amountCents: z.number().int().min(0).nullable().optional(),
  closedReason: z.string().trim().max(CRM_LIMITS.MAX_REASON_LENGTH).nullable().optional(),
  nextActionAt: z.date().nullable().optional(),
  nextActionNote: z
    .string()
    .trim()
    .max(CRM_LIMITS.MAX_NEXT_ACTION_NOTE_LENGTH)
    .nullable()
    .optional(),
  source: z.string().trim().max(CRM_LIMITS.MAX_SOURCE_LENGTH).nullable().optional(),
  sourceRef: plainRef.nullable().optional(),
  attribution: CrmAttributionSchema.nullable().optional(),
  consultationBookingId: shortText(CRM_LIMITS.MAX_REF_LENGTH).nullable().optional(),
  linkedSiteId: shortText(CRM_LIMITS.MAX_REF_LENGTH).nullable().optional(),
  archivedAt: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const CrmDealSchema = CrmDealObjectSchema;
export type CrmDeal = z.infer<typeof CrmDealSchema>;

export const CrmDealInsertSchema = CrmDealObjectSchema.omit({
  id: true,
  stageChangedAt: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
}).refine((deal) => deal.stage !== 'closed_lost' || Boolean(deal.closedReason?.trim()), {
  message: 'closed_lost requires a reason',
  path: ['closedReason'],
});
export type CrmDealInsert = z.infer<typeof CrmDealInsertSchema>;

// =============================================================================
// Activity
// =============================================================================

export const CrmActivityObjectSchema = z.object({
  id: z.uuid(),
  kind: CrmActivityKindSchema,
  dealId: z.uuid().nullable().optional(),
  contactId: z.uuid().nullable().optional(),
  organizationId: z.uuid().nullable().optional(),
  body: z.string().max(CRM_LIMITS.MAX_BODY_LENGTH).nullable().optional(),
  occurredAt: z.date(),
  authorId: z.string().min(1).nullable().optional(),
  externalRef: shortText(CRM_LIMITS.MAX_REF_LENGTH).nullable().optional(),
  createdAt: z.date(),
});

export const CrmActivitySchema = CrmActivityObjectSchema;
export type CrmActivity = z.infer<typeof CrmActivitySchema>;

export const CrmActivityInsertSchema = CrmActivityObjectSchema.omit({
  id: true,
  createdAt: true,
})
  .extend({ occurredAt: z.date().optional() })
  .refine((activity) => Boolean(activity.dealId || activity.contactId || activity.organizationId), {
    message: 'An activity needs a deal, contact or organization',
    path: ['dealId'],
  });
export type CrmActivityInsert = z.infer<typeof CrmActivityInsertSchema>;
