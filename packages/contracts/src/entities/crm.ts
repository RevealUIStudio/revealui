/**
 * Studio CRM Entity Contracts (operator-only MVP)
 *
 * Organizations, contacts, deals and activities for the platform operator's
 * private pipeline. Mirrors packages/db/src/schema/crm.ts.
 *
 * Business Rules:
 * - A contact is never an auth user and never receives mail from the CRM.
 * - Contact email is stored lowercased (the database CHECK enforces it).
 * - Deal stage is one of CRM_DEAL_STAGES. A deal is created in an open stage
 *   (never closed_won or closed_lost) and reaches a closed stage only through
 *   the stage move, which writes the stage_change activity; closed_lost
 *   requires a reason there.
 * - An activity belongs to at least one of a deal, a contact or an
 *   organization; activities are append-only by convention.
 * - Attribution is a strict allowlist of short strings: no IP address,
 *   user agent or raw referrer URL is ever accepted.
 * - Request schemas (Insert, Update, StageMove, ActivityCreate) are strict
 *   and carry no server-owned field: the server sets deal owner, activity
 *   author, occurred time and external ref, and only the stage move writes a
 *   stage_change activity. Unknown keys are rejected, not stripped.
 * - Free text rejects control characters (NUL and the rest of C0, DEL) and
 *   bidirectional override characters; text blocks keep tab, LF and CR.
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

/** Stages a deal may be created in. Closed stages are reached by the stage move only. */
export const CRM_OPEN_DEAL_STAGES = [
  'lead',
  'consultation',
  'pilot',
  'launch',
  'care',
  'parked',
] as const;

export const CRM_ACTIVITY_KINDS = [
  'note',
  'call',
  'email_logged',
  'meeting',
  'stage_change',
] as const;

/** Activity kinds a client may create. stage_change is written only by the stage move. */
export const CRM_CLIENT_ACTIVITY_KINDS = ['note', 'call', 'email_logged', 'meeting'] as const;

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
  /** The amount_cents column is a 32-bit integer. */
  MAX_AMOUNT_CENTS: 2_147_483_647,
} as const;

// =============================================================================
// Enums
// =============================================================================

export const CrmDealStageSchema = z.enum(CRM_DEAL_STAGES);
export type CrmDealStage = z.infer<typeof CrmDealStageSchema>;

export const CrmActivityKindSchema = z.enum(CRM_ACTIVITY_KINDS);
export type CrmActivityKind = z.infer<typeof CrmActivityKindSchema>;

export const CrmOpenDealStageSchema = z.enum(CRM_OPEN_DEAL_STAGES);
export type CrmOpenDealStage = z.infer<typeof CrmOpenDealStageSchema>;

export const CrmClientActivityKindSchema = z.enum(CRM_CLIENT_ACTIVITY_KINDS);
export type CrmClientActivityKind = z.infer<typeof CrmClientActivityKindSchema>;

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

const BIDI_OVERRIDES = new Set([
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

/** U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR break lines in some readers. */
const UNICODE_LINE_BREAKS = new Set([0x2028, 0x2029]);

function hasUnsafeCharacter(value: string, allowLayout: boolean): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20) {
      // Tab, LF and CR are layout in a text block; every other C0 code (NUL included) is not.
      if (allowLayout && (code === 0x09 || code === 0x0a || code === 0x0d)) continue;
      return true;
    }
    // DEL and the C1 controls (U+0080 to U+009F).
    if (code >= 0x7f && code <= 0x9f) return true;
    if (BIDI_OVERRIDES.has(code) || UNICODE_LINE_BREAKS.has(code)) return true;
  }
  return false;
}

/**
 * One line of text: no C0 or C1 control characters, DEL, U+2028, U+2029 or
 * bidirectional overrides anywhere in the value.
 */
export function isSingleLine(value: string): boolean {
  return !hasUnsafeCharacter(value, false);
}

/** A text block: single-line rules, but tab, LF and CR are allowed (U+2028 and U+2029 are not). */
export function isTextBlock(value: string): boolean {
  return !hasUnsafeCharacter(value, true);
}

/** A path or slug with no query string, fragment, whitespace or control character. */
export function isPlainRef(value: string): boolean {
  if (!isSingleLine(value)) return false;
  for (const char of value) {
    if (char === '?' || char === '#' || char.trim() === '') return false;
  }
  return true;
}

/**
 * A reference is a slug, a path or an http(s) link. Anything that starts with
 * a scheme (text before a colon with no slash ahead of it) must be http or https.
 */
export function hasSafeScheme(value: string): boolean {
  const colon = value.indexOf(':');
  if (colon === -1) return true;
  const slash = value.indexOf('/');
  if (slash !== -1 && slash < colon) return true;
  const lower = value.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

/** A same-site path: one leading slash, never a protocol-relative '//host' or a backslash. */
export function isSingleSlashPath(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  return !value.includes('\\');
}

/**
 * A source ref holds no backslash (browsers read it as a slash), and its path
 * form must be a single-slash same-site path, never '//host' or '/\\host'.
 */
export function isSafeSourceRef(value: string): boolean {
  if (value.includes('\\')) return false;
  return !value.startsWith('/') || isSingleSlashPath(value);
}

const MSG_CONTROL = 'Must not contain control characters';
const shortText = (max: number) =>
  z.string().trim().min(1).max(max).refine(isSingleLine, MSG_CONTROL);
const optionalLine = (max: number) => z.string().trim().max(max).refine(isSingleLine, MSG_CONTROL);
const optionalBlock = (max: number) => z.string().trim().max(max).refine(isTextBlock, MSG_CONTROL);
const requiredBlock = (max: number) =>
  z.string().trim().min(1).max(max).refine(isTextBlock, MSG_CONTROL);

const plainRef = z
  .string()
  .trim()
  .min(1)
  .max(CRM_LIMITS.MAX_SOURCE_REF_LENGTH)
  .refine(isPlainRef, 'Must not contain a query string, fragment, spaces or control characters');

const sourceRef = plainRef
  .refine(hasSafeScheme, 'Only http or https links are allowed')
  .refine(isSafeSourceRef, 'Paths must start with a single / and contain no backslash');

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
    .refine(isSingleSlashPath, 'Must be a path starting with a single /')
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
  notes: z
    .string()
    .max(CRM_LIMITS.MAX_NOTES_LENGTH)
    .refine(isTextBlock, MSG_CONTROL)
    .nullable()
    .optional(),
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
}).strict();
export type CrmOrganizationInsert = z.infer<typeof CrmOrganizationInsertSchema>;

export const CrmOrganizationUpdateSchema = CrmOrganizationInsertSchema.partial().strict();
export type CrmOrganizationUpdate = z.infer<typeof CrmOrganizationUpdateSchema>;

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
  title: optionalLine(CRM_LIMITS.MAX_TITLE_LENGTH).nullable().optional(),
  source: optionalLine(CRM_LIMITS.MAX_SOURCE_LENGTH).nullable().optional(),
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
}).strict();
export type CrmContactInsert = z.infer<typeof CrmContactInsertSchema>;

export const CrmContactUpdateSchema = CrmContactInsertSchema.partial().strict();
export type CrmContactUpdate = z.infer<typeof CrmContactUpdateSchema>;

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
  amountCents: z.number().int().min(0).max(CRM_LIMITS.MAX_AMOUNT_CENTS).nullable().optional(),
  closedReason: optionalBlock(CRM_LIMITS.MAX_REASON_LENGTH).nullable().optional(),
  nextActionAt: z.date().nullable().optional(),
  nextActionNote: optionalBlock(CRM_LIMITS.MAX_NEXT_ACTION_NOTE_LENGTH).nullable().optional(),
  source: optionalLine(CRM_LIMITS.MAX_SOURCE_LENGTH).nullable().optional(),
  sourceRef: sourceRef.nullable().optional(),
  attribution: CrmAttributionSchema.nullable().optional(),
  consultationBookingId: shortText(CRM_LIMITS.MAX_REF_LENGTH).nullable().optional(),
  linkedSiteId: shortText(CRM_LIMITS.MAX_REF_LENGTH).nullable().optional(),
  archivedAt: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const CrmDealSchema = CrmDealObjectSchema;
export type CrmDeal = z.infer<typeof CrmDealSchema>;

/** Client-writable deal fields. ownerId, stageChangedAt and archivedAt are server-owned. */
const CrmDealClientFieldsSchema = CrmDealObjectSchema.omit({
  id: true,
  stageChangedAt: true,
  ownerId: true,
  nextActionAt: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
})
  .extend({ nextActionAt: z.iso.datetime({ offset: true }).nullable().optional() })
  .strict();

/**
 * A deal is created open (never closed_won or closed_lost) and without a
 * closed reason; closing goes through the stage move, which records the
 * stage_change activity. Creating closed would skip that record.
 */
export const CrmDealInsertSchema = CrmDealClientFieldsSchema.omit({
  stage: true,
  closedReason: true,
})
  .extend({ stage: CrmOpenDealStageSchema.default('lead') })
  .strict();
export type CrmDealInsert = z.infer<typeof CrmDealInsertSchema>;

/** Non-stage deal edits. Stage and closed reason change only through the stage move. */
export const CrmDealUpdateSchema = CrmDealClientFieldsSchema.omit({
  stage: true,
  closedReason: true,
})
  .partial()
  .strict();
export type CrmDealUpdate = z.infer<typeof CrmDealUpdateSchema>;

export const CrmDealStageMoveSchema = z
  .strictObject({
    to: CrmDealStageSchema,
    reason: requiredBlock(CRM_LIMITS.MAX_REASON_LENGTH).optional(),
  })
  .refine((move) => move.to !== 'closed_lost' || Boolean(move.reason), {
    message: 'closed_lost requires a reason',
    path: ['reason'],
  });
export type CrmDealStageMove = z.infer<typeof CrmDealStageMoveSchema>;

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

/**
 * Client-created activity on a parent taken from the route path. authorId,
 * occurredAt and externalRef are server-owned; stage_change is not accepted.
 */
export const CrmActivityCreateSchema = z.strictObject({
  kind: CrmClientActivityKindSchema,
  body: requiredBlock(CRM_LIMITS.MAX_BODY_LENGTH),
});
export type CrmActivityCreate = z.infer<typeof CrmActivityCreateSchema>;

export const CrmActivityInsertSchema = CrmActivityCreateSchema.extend({
  dealId: z.uuid().nullable().optional(),
  contactId: z.uuid().nullable().optional(),
  organizationId: z.uuid().nullable().optional(),
})
  .strict()
  .refine((activity) => Boolean(activity.dealId || activity.contactId || activity.organizationId), {
    message: 'An activity needs a deal, contact or organization',
    path: ['dealId'],
  });
export type CrmActivityInsert = z.infer<typeof CrmActivityInsertSchema>;
