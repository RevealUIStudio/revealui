/**
 * Studio CRM queries (operator-only MVP).
 *
 * Reads and writes for crm_organizations, crm_contacts, crm_deals and
 * crm_activities. Route handlers pass a transaction to every write so the
 * mutation and its audit row commit together. insertCrmActivity is the only
 * writer of crm_activities, and moveCrmDealStage is the only caller that
 * writes a stage_change row.
 *
 * Updates only touch live rows (archived_at IS NULL) and return null when no
 * row matched, so an archive that lands between a caller's check and its
 * update is a conflict for the caller to report, never a silent edit.
 */

import { and, desc, eq, ilike, isNotNull, isNull, or, type SQL } from 'drizzle-orm';
import type { Database } from '../client/index.js';
import {
  type CrmActivity,
  type CrmDeal,
  crmActivities,
  crmContacts,
  crmDeals,
  crmOrganizations,
  type NewCrmActivity,
  type NewCrmContact,
  type NewCrmDeal,
  type NewCrmOrganization,
} from '../schema/crm.js';

/** Hard maximum page size for every CRM list. */
export const CRM_MAX_PAGE_SIZE = 100;

export interface CrmPage {
  limit: number;
  offset: number;
}

function page(input: CrmPage): CrmPage {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit)), CRM_MAX_PAGE_SIZE);
  return { limit, offset: Math.max(0, Math.trunc(input.offset)) };
}

/** Escapes LIKE wildcards so a search term matches literally. */
export function escapeLikePattern(value: string): string {
  let out = '';
  for (const char of value) {
    if (char === '%' || char === '_' || char === '\\') out += '\\';
    out += char;
  }
  return out;
}

function contains(value: string): string {
  return `%${escapeLikePattern(value)}%`;
}

type ArchivableTable = typeof crmOrganizations | typeof crmContacts | typeof crmDeals;

function archiveFilter(table: ArchivableTable, includeArchived: boolean | undefined): SQL[] {
  return includeArchived ? [] : [isNull(table.archivedAt)];
}

// =============================================================================
// Organizations
// =============================================================================

export async function listCrmOrganizations(
  db: Database,
  filters: CrmPage & { q?: string; includeArchived?: boolean },
) {
  const { limit, offset } = page(filters);
  const conditions = archiveFilter(crmOrganizations, filters.includeArchived);
  if (filters.q) conditions.push(ilike(crmOrganizations.name, contains(filters.q)));
  return db
    .select()
    .from(crmOrganizations)
    .where(and(...conditions))
    .orderBy(desc(crmOrganizations.createdAt), desc(crmOrganizations.id))
    .limit(limit)
    .offset(offset);
}

/**
 * Reads one organization. With lock 'share' the row is share-locked until the
 * transaction ends, so a parent cannot be archived while a child is created.
 */
export async function getCrmOrganization(db: Database, id: string, options?: { lock?: 'share' }) {
  const query = db.select().from(crmOrganizations).where(eq(crmOrganizations.id, id)).limit(1);
  const rows = options?.lock === 'share' ? await query.for('share') : await query;
  return rows[0] ?? null;
}

export async function createCrmOrganization(db: Database, values: NewCrmOrganization) {
  const [row] = await db.insert(crmOrganizations).values(values).returning();
  return row ?? null;
}

export async function updateCrmOrganization(
  db: Database,
  id: string,
  values: Partial<NewCrmOrganization>,
) {
  const [row] = await db
    .update(crmOrganizations)
    .set(values)
    .where(and(eq(crmOrganizations.id, id), isNull(crmOrganizations.archivedAt)))
    .returning();
  return row ?? null;
}

// =============================================================================
// Contacts
// =============================================================================

export async function listCrmContacts(
  db: Database,
  filters: CrmPage & { q?: string; organizationId?: string; includeArchived?: boolean },
) {
  const { limit, offset } = page(filters);
  const conditions = archiveFilter(crmContacts, filters.includeArchived);
  if (filters.organizationId)
    conditions.push(eq(crmContacts.organizationId, filters.organizationId));
  if (filters.q) {
    const term = contains(filters.q);
    const match = or(ilike(crmContacts.displayName, term), ilike(crmContacts.email, term));
    if (match) conditions.push(match);
  }
  return db
    .select()
    .from(crmContacts)
    .where(and(...conditions))
    .orderBy(desc(crmContacts.createdAt), desc(crmContacts.id))
    .limit(limit)
    .offset(offset);
}

/**
 * Reads one contact. With lock 'share' the row is share-locked until the
 * transaction ends, so a contact cannot be archived while a deal points at it.
 */
export async function getCrmContact(db: Database, id: string, options?: { lock?: 'share' }) {
  const query = db.select().from(crmContacts).where(eq(crmContacts.id, id)).limit(1);
  const rows = options?.lock === 'share' ? await query.for('share') : await query;
  return rows[0] ?? null;
}

export async function createCrmContact(db: Database, values: NewCrmContact) {
  const [row] = await db.insert(crmContacts).values(values).returning();
  return row ?? null;
}

export async function updateCrmContact(db: Database, id: string, values: Partial<NewCrmContact>) {
  const [row] = await db
    .update(crmContacts)
    .set(values)
    .where(and(eq(crmContacts.id, id), isNull(crmContacts.archivedAt)))
    .returning();
  return row ?? null;
}

// =============================================================================
// Deals
// =============================================================================

export async function listCrmDeals(
  db: Database,
  filters: CrmPage & { stage?: string; ownerId?: string; includeArchived?: boolean },
) {
  const { limit, offset } = page(filters);
  const conditions = archiveFilter(crmDeals, filters.includeArchived);
  if (filters.stage) conditions.push(eq(crmDeals.stage, filters.stage));
  if (filters.ownerId) conditions.push(eq(crmDeals.ownerId, filters.ownerId));
  return db
    .select()
    .from(crmDeals)
    .where(and(...conditions))
    .orderBy(desc(crmDeals.createdAt), desc(crmDeals.id))
    .limit(limit)
    .offset(offset);
}

/**
 * Reads one deal. With lock 'share' the row is share-locked until the
 * transaction ends, so a deal cannot be archived while an activity is logged.
 */
export async function getCrmDeal(db: Database, id: string, options?: { lock?: 'share' }) {
  const query = db.select().from(crmDeals).where(eq(crmDeals.id, id)).limit(1);
  const rows = options?.lock === 'share' ? await query.for('share') : await query;
  return rows[0] ?? null;
}

export async function createCrmDeal(db: Database, values: NewCrmDeal) {
  const [row] = await db.insert(crmDeals).values(values).returning();
  return row ?? null;
}

export async function updateCrmDeal(db: Database, id: string, values: Partial<NewCrmDeal>) {
  const [row] = await db
    .update(crmDeals)
    .set(values)
    .where(and(eq(crmDeals.id, id), isNull(crmDeals.archivedAt)))
    .returning();
  return row ?? null;
}

// =============================================================================
// Archive and restore (all three archivable tables)
// =============================================================================

export type CrmArchivableEntity = 'organization' | 'contact' | 'deal';

const ARCHIVABLE: Record<CrmArchivableEntity, ArchivableTable> = {
  organization: crmOrganizations,
  contact: crmContacts,
  deal: crmDeals,
};

/**
 * Sets or clears archived_at. Returns 'not_found', 'unchanged' when the row is
 * already in the requested state, or the row id when it changed.
 */
export async function setCrmArchived(
  db: Database,
  entity: CrmArchivableEntity,
  id: string,
  archived: boolean,
): Promise<'not_found' | 'unchanged' | { id: string }> {
  const table = ARCHIVABLE[entity];
  const stateFilter = archived ? isNull(table.archivedAt) : isNotNull(table.archivedAt);
  const [row] = await db
    .update(table)
    .set({ archivedAt: archived ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(table.id, id), stateFilter))
    .returning({ id: table.id });
  if (row) return { id: row.id };
  const [exists] = await db.select({ id: table.id }).from(table).where(eq(table.id, id)).limit(1);
  return exists ? 'unchanged' : 'not_found';
}

// =============================================================================
// Activities
// =============================================================================

/** The only writer of crm_activities. */
export async function insertCrmActivity(db: Database, values: NewCrmActivity) {
  const [row] = await db.insert(crmActivities).values(values).returning();
  if (!row) throw new Error('CRM activity insert returned no row');
  return row;
}

export async function listCrmDealActivities(db: Database, dealId: string, filters: CrmPage) {
  const { limit, offset } = page(filters);
  return db
    .select()
    .from(crmActivities)
    .where(eq(crmActivities.dealId, dealId))
    .orderBy(desc(crmActivities.occurredAt), desc(crmActivities.createdAt))
    .limit(limit)
    .offset(offset);
}

// =============================================================================
// Stage move
// =============================================================================

const REASON_STAGES = new Set(['closed_lost', 'parked']);

export type CrmStageMoveResult =
  | { status: 'not_found' }
  | { status: 'archived' }
  | { status: 'unchanged' }
  | { status: 'moved'; from: string; deal: CrmDeal; activity: CrmActivity };

/**
 * Moves a deal to a new stage and writes one stage_change activity. Run it in
 * a transaction: the row lock, the update and the activity share it.
 */
export async function moveCrmDealStage(
  db: Database,
  input: { dealId: string; to: string; reason?: string; actorId: string },
): Promise<CrmStageMoveResult> {
  const [current] = await db
    .select()
    .from(crmDeals)
    .where(eq(crmDeals.id, input.dealId))
    .limit(1)
    .for('update');
  if (!current) return { status: 'not_found' };
  if (current.archivedAt) return { status: 'archived' };
  if (current.stage === input.to) return { status: 'unchanged' };

  const now = new Date();
  const [deal] = await db
    .update(crmDeals)
    .set({
      stage: input.to,
      stageChangedAt: now,
      closedReason: REASON_STAGES.has(input.to) ? (input.reason ?? null) : null,
    })
    .where(eq(crmDeals.id, input.dealId))
    .returning();
  if (!deal) return { status: 'not_found' };

  const activity = await insertCrmActivity(db, {
    kind: 'stage_change',
    dealId: deal.id,
    body: `${current.stage} to ${input.to}${input.reason ? `: ${input.reason}` : ''}`,
    authorId: input.actorId,
    occurredAt: now,
  });
  return { status: 'moved', from: current.stage, deal, activity };
}
