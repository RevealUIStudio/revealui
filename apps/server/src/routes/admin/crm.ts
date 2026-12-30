/**
 * Operator-only Studio CRM API.
 *
 * Mounted at /api/admin/crm and /api/v1/admin/crm. Every route passes the
 * same module gate first: the REVEALUI_CRM_ENABLED flag (404 when off), then
 * authentication (401) and the platform operator check (403). A tenant owner
 * or admin is not enough.
 *
 * Every write goes through commitAudited: the mutation and one audit_log row
 * (through audit.log, the one audit door) commit in one transaction or not at
 * all. There is no fallback for a driver without transactions; the write is
 * refused. Audit payloads carry ids, stages and changed field names only, and
 * error bodies never echo submitted values.
 *
 * Reads and writes share one failure rule. A driver error message can carry
 * submitted values (a search term, an email) and the request URL carries the
 * query string, so a failed CRM request is answered by this module: it logs
 * and reports only a fixed label, the SQLSTATE and the request id, and it
 * never reaches the app error handler, which would log the driver message,
 * store it in error_events and send it to Sentry. The Sentry SDK attaches the
 * request URL, cookies and headers to its events on its own; the shared scrub
 * in lib/sentry-scrub.ts removes the query string, cookies, request body and
 * non-allowlisted headers from error events and transactions (its header
 * comment lists exactly what it covers and what it does not).
 */

import {
  CRM_DEAL_STAGES,
  CrmActivityCreateSchema,
  CrmContactInsertSchema,
  CrmContactUpdateSchema,
  CrmDealInsertSchema,
  CrmDealStageMoveSchema,
  CrmDealUpdateSchema,
  CrmOrganizationInsertSchema,
  CrmOrganizationUpdateSchema,
  isSingleLine,
} from '@revealui/contracts/entities';
import { logger } from '@revealui/core/observability/logger';
import { audit, getClientIp } from '@revealui/core/security';
import { type Database, withTransaction } from '@revealui/db/client';
import * as crm from '@revealui/db/queries/crm';
import { createRoute, OpenAPIHono, z } from '@revealui/openapi';
import * as Sentry from '@sentry/node';
import type { Context, MiddlewareHandler } from 'hono';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { isFleetOperator } from '../../lib/access.js';
import type { ApiAuthUser } from '../../lib/api-roles.js';
import { isCrmEnabled } from '../../lib/crm-enabled.js';

type CrmVariables = { db: Database; user?: ApiAuthUser; requestId?: string };
type CrmContext = Context<{ Variables: CrmVariables }>;

// =============================================================================
// Gate: flag, then authentication, then operator
// =============================================================================

/** 404 for every CRM path while the flag is off. Also mounted ahead of auth in app.ts. */
export const crmFlagGate: MiddlewareHandler = createMiddleware(async (c, next) => {
  if (!isCrmEnabled()) return c.json({ success: false, error: 'Not found' }, 404);
  await next();
});

const requireOperator = createMiddleware<{ Variables: CrmVariables }>(async (c, next) => {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Authentication required' });
  if (!isFleetOperator(user)) throw new HTTPException(403, { message: 'Operator access required' });
  await next();
});

const app = new OpenAPIHono<{ Variables: CrmVariables }>({
  // Generic body: a validation error never echoes what was submitted.
  defaultHook: (result, c) => {
    if (!result.success) return c.json({ success: false as const, error: 'Invalid request' }, 400);
  },
});
app.use('*', crmFlagGate);
app.use('*', requireOperator);

// The only error handler a CRM request can reach (a mounted sub-app handler
// takes over from the app one). HTTP errors keep the app error shape; any other
// error is reported without its message or the request URL.
app.onError((err, c) => {
  const requestId = c.get('requestId');
  if (err instanceof HTTPException) {
    return c.json(
      { success: false as const, error: err.message, code: `HTTP_${err.status}`, requestId },
      err.status,
    );
  }
  reportFailure('CRM request failed', sqlState(err), requestId);
  return c.json(
    {
      success: false as const,
      error: 'CRM request failed',
      code: 'INTERNAL_ERROR',
      requestId,
    },
    500,
  );
});

// =============================================================================
// One audit door for every CRM write
// =============================================================================

type CrmResourceType = 'crm_organization' | 'crm_contact' | 'crm_deal' | 'crm_activity';

interface CrmAuditRecord {
  resourceType: CrmResourceType;
  resourceId: string;
  action: 'created' | 'updated' | 'archived' | 'restored' | 'stage_changed';
  changes?: { before: Record<string, unknown>; after: Record<string, unknown> };
  metadata?: Record<string, unknown>;
}

class CrmAuditWriteFailed extends Error {
  constructor() {
    super('CRM audit write failed');
    this.name = 'CrmAuditWriteFailed';
  }
}

/** Walks the driver cause chain for a Postgres SQLSTATE code. */
function sqlState(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && code.length === 5) return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * Logs and reports a failed CRM request. Only the label, the SQLSTATE and the
 * request id leave this function: not the error message, stack or cause. It
 * adds no URL; the request URL the SDK attaches loses its query string (which
 * can hold a search term or an email) in lib/sentry-scrub.ts.
 */
function reportFailure(label: string, code: string | undefined, requestId: string | undefined) {
  logger.error(label, undefined, { code: code ?? 'none', ...(requestId ? { requestId } : {}) });
  Sentry.captureMessage(label, {
    level: 'error',
    tags: { sqlstate: code ?? 'none' },
    extra: { requestId },
  });
}

function toHttpError(err: unknown, kind: 'read' | 'write', c: CrmContext): HTTPException {
  if (err instanceof HTTPException) return err;
  const requestId = c.get('requestId');
  if (err instanceof CrmAuditWriteFailed) {
    reportFailure('CRM audit write failed; mutation rolled back', undefined, requestId);
    return new HTTPException(500, { message: 'Audit write failed' });
  }
  const code = sqlState(err);
  if (kind === 'write') {
    if (code === '23503') return new HTTPException(422, { message: 'Referenced record not found' });
    if (code === '23505') return new HTTPException(409, { message: 'Record already exists' });
    if (code === '23514') return new HTTPException(400, { message: 'Invalid request' });
  }
  const message = kind === 'read' ? 'CRM read failed' : 'CRM write failed';
  reportFailure(message, code, requestId);
  return new HTTPException(500, { message });
}

/** Runs a CRM read; a driver error becomes the generic 'CRM read failed' 500. */
async function guardRead<T>(c: CrmContext, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    throw toHttpError(err, 'read', c);
  }
}

/**
 * Runs a CRM mutation and its audit row in one transaction. The only caller
 * of audit.log in this module; withTransaction refuses (and nothing is
 * written) when the client cannot open a transaction.
 */
async function commitAudited<T>(
  c: CrmContext,
  mutate: (tx: Database) => Promise<T>,
  describe: (result: T) => CrmAuditRecord,
): Promise<T> {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Authentication required' });
  const ip = getClientIp(c.req.raw);
  const requestId = c.get('requestId');
  try {
    return await withTransaction(c.get('db'), async (tx) => {
      const result = await mutate(tx);
      const record = describe(result);
      try {
        await audit.log(
          {
            type: record.action === 'created' ? 'data.create' : 'data.update',
            severity: 'medium',
            actor: { id: user.id, type: 'user', ...(ip !== 'unknown' ? { ip } : {}) },
            resource: { type: record.resourceType, id: record.resourceId },
            action: `${record.resourceType}.${record.action}`,
            result: 'success',
            ...(record.changes ? { changes: record.changes } : {}),
            metadata: { ...record.metadata, ...(requestId ? { requestId } : {}) },
          },
          { db: tx },
        );
      } catch {
        throw new CrmAuditWriteFailed();
      }
      return result;
    });
  } catch (err) {
    throw toHttpError(err, 'write', c);
  }
}

// =============================================================================
// Schemas and helpers
// =============================================================================

const TAGS = ['admin', 'crm'];
const Iso = z.string().openapi({ type: 'string', format: 'date-time' });
const IsoOrNull = z.string().nullable().openapi({ type: 'string', format: 'date-time' });
const Text = z.string().nullable();

const OrganizationOut = z
  .object({
    id: z.string(),
    name: z.string(),
    domain: Text,
    notes: Text,
    archivedAt: IsoOrNull,
    createdAt: Iso,
    updatedAt: Iso,
  })
  .openapi('CrmOrganization');

const ContactOut = z
  .object({
    id: z.string(),
    organizationId: Text,
    displayName: z.string(),
    email: Text,
    title: Text,
    source: Text,
    archivedAt: IsoOrNull,
    createdAt: Iso,
    updatedAt: Iso,
  })
  .openapi('CrmContact');

const DealOut = z
  .object({
    id: z.string(),
    organizationId: Text,
    primaryContactId: Text,
    title: z.string(),
    stage: z.string(),
    stageChangedAt: Iso,
    ownerId: Text,
    amountCents: z.number().nullable(),
    closedReason: Text,
    nextActionAt: IsoOrNull,
    nextActionNote: Text,
    source: Text,
    sourceRef: Text,
    attribution: z.unknown(),
    consultationBookingId: Text,
    linkedSiteId: Text,
    archivedAt: IsoOrNull,
    createdAt: Iso,
    updatedAt: Iso,
  })
  .openapi('CrmDeal');

const ActivityOut = z
  .object({
    id: z.string(),
    kind: z.string(),
    dealId: Text,
    contactId: Text,
    organizationId: Text,
    body: Text,
    occurredAt: Iso,
    authorId: Text,
    externalRef: Text,
    createdAt: Iso,
  })
  .openapi('CrmActivity');

// Errors share one generic body shape ({ success: false, error }) set by the
// server error handler, so the spec lists descriptions only.
const ERRORS = {
  400: { description: 'Invalid request' },
  401: { description: 'Authentication required' },
  403: { description: 'Operator access required' },
  404: { description: 'Not found, or the CRM is disabled' },
  409: { description: 'Conflict with the current record state' },
  422: { description: 'Referenced record not found' },
  500: { description: 'Request failed; a write is rolled back' },
};

function json<T extends z.ZodType>(schema: T, description: string) {
  return { content: { 'application/json': { schema } }, description };
}
function body<T extends z.ZodType>(schema: T) {
  return { content: { 'application/json': { schema } }, required: true };
}
function one<T extends z.ZodType>(schema: T) {
  return z.object({ success: z.literal(true), data: schema });
}
function many<T extends z.ZodType>(schema: T) {
  return z.object({
    success: z.literal(true),
    data: z.array(schema),
    pagination: z.object({ limit: z.number(), offset: z.number() }),
  });
}

const IdParam = z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) });
const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(crm.CRM_MAX_PAGE_SIZE).default(20),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
  includeArchived: z.enum(['true', 'false']).optional(),
});
// Single-line only: a NUL or other control character is a 400, never a driver error.
const SearchTerm = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(isSingleLine, 'Invalid value')
  .optional();
const OwnerFilter = z.string().min(1).max(200).refine(isSingleLine, 'Invalid value').optional();

type Serialized<T> = {
  [K in keyof T]: T[K] extends Date ? string : T[K] extends Date | null ? string | null : T[K];
};
function serialize<T extends Record<string, unknown>>(row: T): Serialized<T> {
  const entries = Object.entries(row).map(
    ([key, value]) => [key, value instanceof Date ? value.toISOString() : value] as const,
  );
  return Object.fromEntries(entries) as Serialized<T>;
}

function toDate(value: string | null | undefined): Date | null | undefined {
  return typeof value === 'string' ? new Date(value) : value;
}

function notFound(): HTTPException {
  return new HTTPException(404, { message: 'Not found' });
}

function required<T>(row: T | null): T {
  if (!row) throw new Error('CRM write returned no row');
  return row;
}

/** An update matches live rows only; no match right after a live read means an archive won the race. */
function updated<T>(row: T | null): T {
  if (!row) throw new HTTPException(409, { message: 'Archived records are read only' });
  return row;
}

/** Locks the parent organization and refuses an archived or missing one. */
async function requireOpenOrganization(tx: Database, organizationId: string | null | undefined) {
  if (!organizationId) return;
  const organization = await crm.getCrmOrganization(tx, organizationId, { lock: 'share' });
  if (!organization) throw new HTTPException(422, { message: 'Referenced record not found' });
  if (organization.archivedAt) {
    throw new HTTPException(409, { message: 'Organization is archived' });
  }
}

/** Locks the primary contact and refuses an archived or missing one. */
async function requireOpenContact(tx: Database, contactId: string | null | undefined) {
  if (!contactId) return;
  const contact = await crm.getCrmContact(tx, contactId, { lock: 'share' });
  if (!contact) throw new HTTPException(422, { message: 'Referenced record not found' });
  if (contact.archivedAt) {
    throw new HTTPException(409, { message: 'Contact is archived' });
  }
}

function fieldNames(values: Record<string, unknown>): string[] {
  const names = Object.keys(values);
  if (names.length === 0) throw new HTTPException(400, { message: 'Invalid request' });
  return names.sort();
}

async function requireLive<T extends { archivedAt: Date | null }>(row: Promise<T | null>) {
  const found = await row;
  if (!found) throw notFound();
  if (found.archivedAt) throw new HTTPException(409, { message: 'Archived records are read only' });
  return found;
}

// =============================================================================
// Organizations
// =============================================================================

app.openapi(
  createRoute({
    method: 'get',
    path: '/organizations',
    tags: TAGS,
    summary: 'List CRM organizations',
    request: { query: PageQuery.extend({ q: SearchTerm }) },
    responses: { 200: json(many(OrganizationOut), 'Organizations'), ...ERRORS },
  }),
  async (c) => {
    const { includeArchived, ...filters } = c.req.valid('query');
    const rows = await guardRead(c, () =>
      crm.listCrmOrganizations(c.get('db'), {
        ...filters,
        includeArchived: includeArchived === 'true',
      }),
    );
    const pagination = { limit: filters.limit, offset: filters.offset };
    return c.json({ success: true as const, data: rows.map(serialize), pagination }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/organizations',
    tags: TAGS,
    summary: 'Create a CRM organization',
    request: { body: body(CrmOrganizationInsertSchema) },
    responses: { 201: json(one(OrganizationOut), 'Organization created'), ...ERRORS },
  }),
  async (c) => {
    const values = c.req.valid('json');
    const row = await commitAudited(
      c,
      async (tx) => required(await crm.createCrmOrganization(tx, values)),
      (created) => ({
        resourceType: 'crm_organization',
        resourceId: created.id,
        action: 'created',
      }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 201);
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/organizations/{id}',
    tags: TAGS,
    summary: 'Get a CRM organization',
    request: { params: IdParam },
    responses: { 200: json(one(OrganizationOut), 'Organization'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const row = await guardRead(c, () => crm.getCrmOrganization(c.get('db'), id));
    if (!row) throw notFound();
    return c.json({ success: true as const, data: serialize(row) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'patch',
    path: '/organizations/{id}',
    tags: TAGS,
    summary: 'Update a CRM organization',
    request: { params: IdParam, body: body(CrmOrganizationUpdateSchema) },
    responses: { 200: json(one(OrganizationOut), 'Organization updated'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const values = c.req.valid('json');
    const fields = fieldNames(values);
    const row = await commitAudited(
      c,
      async (tx) => {
        await requireLive(crm.getCrmOrganization(tx, id));
        return updated(await crm.updateCrmOrganization(tx, id, values));
      },
      () => ({
        resourceType: 'crm_organization',
        resourceId: id,
        action: 'updated',
        metadata: { fields },
      }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 200);
  },
);

// =============================================================================
// Contacts
// =============================================================================

app.openapi(
  createRoute({
    method: 'get',
    path: '/contacts',
    tags: TAGS,
    summary: 'List CRM contacts',
    request: { query: PageQuery.extend({ q: SearchTerm, organizationId: z.uuid().optional() }) },
    responses: { 200: json(many(ContactOut), 'Contacts'), ...ERRORS },
  }),
  async (c) => {
    const { includeArchived, ...filters } = c.req.valid('query');
    const rows = await guardRead(c, () =>
      crm.listCrmContacts(c.get('db'), {
        ...filters,
        includeArchived: includeArchived === 'true',
      }),
    );
    const pagination = { limit: filters.limit, offset: filters.offset };
    return c.json({ success: true as const, data: rows.map(serialize), pagination }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/contacts',
    tags: TAGS,
    summary: 'Create a CRM contact (never an auth user)',
    request: { body: body(CrmContactInsertSchema) },
    responses: { 201: json(one(ContactOut), 'Contact created'), ...ERRORS },
  }),
  async (c) => {
    const values = c.req.valid('json');
    const row = await commitAudited(
      c,
      async (tx) => {
        await requireOpenOrganization(tx, values.organizationId);
        return required(await crm.createCrmContact(tx, values));
      },
      (created) => ({ resourceType: 'crm_contact', resourceId: created.id, action: 'created' }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 201);
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/contacts/{id}',
    tags: TAGS,
    summary: 'Get a CRM contact',
    request: { params: IdParam },
    responses: { 200: json(one(ContactOut), 'Contact'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const row = await guardRead(c, () => crm.getCrmContact(c.get('db'), id));
    if (!row) throw notFound();
    return c.json({ success: true as const, data: serialize(row) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'patch',
    path: '/contacts/{id}',
    tags: TAGS,
    summary: 'Update a CRM contact',
    request: { params: IdParam, body: body(CrmContactUpdateSchema) },
    responses: { 200: json(one(ContactOut), 'Contact updated'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const values = c.req.valid('json');
    const fields = fieldNames(values);
    const row = await commitAudited(
      c,
      async (tx) => {
        await requireLive(crm.getCrmContact(tx, id));
        await requireOpenOrganization(tx, values.organizationId);
        return updated(await crm.updateCrmContact(tx, id, values));
      },
      () => ({
        resourceType: 'crm_contact',
        resourceId: id,
        action: 'updated',
        metadata: { fields },
      }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 200);
  },
);

// =============================================================================
// Deals
// =============================================================================

app.openapi(
  createRoute({
    method: 'get',
    path: '/deals',
    tags: TAGS,
    summary: 'List CRM deals',
    request: {
      query: PageQuery.extend({
        stage: z.enum(CRM_DEAL_STAGES).optional(),
        ownerId: OwnerFilter,
      }),
    },
    responses: { 200: json(many(DealOut), 'Deals'), ...ERRORS },
  }),
  async (c) => {
    const { includeArchived, ...filters } = c.req.valid('query');
    const rows = await guardRead(c, () =>
      crm.listCrmDeals(c.get('db'), {
        ...filters,
        includeArchived: includeArchived === 'true',
      }),
    );
    const pagination = { limit: filters.limit, offset: filters.offset };
    return c.json({ success: true as const, data: rows.map(serialize), pagination }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/deals',
    tags: TAGS,
    summary: 'Create a CRM deal owned by the calling operator',
    request: { body: body(CrmDealInsertSchema) },
    responses: { 201: json(one(DealOut), 'Deal created'), ...ERRORS },
  }),
  async (c) => {
    const { nextActionAt, ...values } = c.req.valid('json');
    const ownerId = c.get('user')?.id;
    const row = await commitAudited(
      c,
      async (tx) => {
        await requireOpenOrganization(tx, values.organizationId);
        await requireOpenContact(tx, values.primaryContactId);
        return required(
          await crm.createCrmDeal(tx, { ...values, nextActionAt: toDate(nextActionAt), ownerId }),
        );
      },
      (created) => ({
        resourceType: 'crm_deal',
        resourceId: created.id,
        action: 'created',
        metadata: { stage: created.stage },
      }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 201);
  },
);

app.openapi(
  createRoute({
    method: 'get',
    path: '/deals/{id}',
    tags: TAGS,
    summary: 'Get a CRM deal',
    request: { params: IdParam },
    responses: { 200: json(one(DealOut), 'Deal'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const row = await guardRead(c, () => crm.getCrmDeal(c.get('db'), id));
    if (!row) throw notFound();
    return c.json({ success: true as const, data: serialize(row) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'patch',
    path: '/deals/{id}',
    tags: TAGS,
    summary: 'Update non-stage fields of a CRM deal',
    request: { params: IdParam, body: body(CrmDealUpdateSchema) },
    responses: { 200: json(one(DealOut), 'Deal updated'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { nextActionAt, ...rest } = c.req.valid('json');
    const values =
      nextActionAt === undefined ? rest : { ...rest, nextActionAt: toDate(nextActionAt) };
    const fields = fieldNames(values);
    const row = await commitAudited(
      c,
      async (tx) => {
        await requireLive(crm.getCrmDeal(tx, id));
        await requireOpenOrganization(tx, values.organizationId);
        await requireOpenContact(tx, values.primaryContactId);
        return updated(await crm.updateCrmDeal(tx, id, values));
      },
      () => ({ resourceType: 'crm_deal', resourceId: id, action: 'updated', metadata: { fields } }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/deals/{id}/stage',
    tags: TAGS,
    summary: 'Move a CRM deal to another stage (writes one stage_change activity)',
    request: { params: IdParam, body: body(CrmDealStageMoveSchema) },
    responses: {
      200: json(one(z.object({ deal: DealOut, activity: ActivityOut })), 'Stage moved'),
      ...ERRORS,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { to, reason } = c.req.valid('json');
    const actorId = c.get('user')?.id ?? '';
    const moved = await commitAudited(
      c,
      async (tx) => {
        const result = await crm.moveCrmDealStage(tx, { dealId: id, to, reason, actorId });
        if (result.status === 'not_found') throw notFound();
        if (result.status === 'archived')
          throw new HTTPException(409, { message: 'Archived records are read only' });
        if (result.status === 'unchanged')
          throw new HTTPException(409, { message: 'Deal is already in that stage' });
        return result;
      },
      (result) => ({
        resourceType: 'crm_deal',
        resourceId: id,
        action: 'stage_changed',
        changes: { before: { stage: result.from }, after: { stage: result.deal.stage } },
        metadata: { activityId: result.activity.id },
      }),
    );
    const data = { deal: serialize(moved.deal), activity: serialize(moved.activity) };
    return c.json({ success: true as const, data }, 200);
  },
);

// =============================================================================
// Deal activities
// =============================================================================

app.openapi(
  createRoute({
    method: 'get',
    path: '/deals/{id}/activities',
    tags: TAGS,
    summary: 'List activities on a CRM deal, newest first',
    request: { params: IdParam, query: PageQuery.omit({ includeArchived: true }) },
    responses: { 200: json(many(ActivityOut), 'Activities'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const pagination = c.req.valid('query');
    const db = c.get('db');
    const rows = await guardRead(c, async () => {
      if (!(await crm.getCrmDeal(db, id))) return null;
      return crm.listCrmDealActivities(db, id, pagination);
    });
    if (!rows) throw notFound();
    return c.json({ success: true as const, data: rows.map(serialize), pagination }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: '/deals/{id}/activities',
    tags: TAGS,
    summary: 'Log a note, call, email summary or meeting on a CRM deal',
    request: { params: IdParam, body: body(CrmActivityCreateSchema) },
    responses: { 201: json(one(ActivityOut), 'Activity logged'), ...ERRORS },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { kind, body: text } = c.req.valid('json');
    const authorId = c.get('user')?.id;
    const row = await commitAudited(
      c,
      async (tx) => {
        // Share lock: an archive that races this insert waits, then sees the activity.
        await requireLive(crm.getCrmDeal(tx, id, { lock: 'share' }));
        return crm.insertCrmActivity(tx, { kind, body: text, dealId: id, authorId });
      },
      (created) => ({
        resourceType: 'crm_activity',
        resourceId: created.id,
        action: 'created',
        metadata: { dealId: id, kind },
      }),
    );
    return c.json({ success: true as const, data: serialize(row) }, 201);
  },
);

// =============================================================================
// Archive and restore
// =============================================================================

const ARCHIVE_TARGETS = [
  { entity: 'organization', path: '/organizations', resourceType: 'crm_organization' },
  { entity: 'contact', path: '/contacts', resourceType: 'crm_contact' },
  { entity: 'deal', path: '/deals', resourceType: 'crm_deal' },
] as const;

for (const target of ARCHIVE_TARGETS) {
  for (const archived of [true, false]) {
    const verb = archived ? 'archive' : 'restore';
    app.openapi(
      createRoute({
        method: 'post',
        path: `${target.path}/{id}/${verb}`,
        tags: TAGS,
        summary: `${archived ? 'Archive' : 'Restore'} a CRM ${target.entity}`,
        request: { params: IdParam },
        responses: {
          200: json(one(z.object({ id: z.string(), archived: z.boolean() })), `${verb} done`),
          ...ERRORS,
        },
      }),
      async (c) => {
        const { id } = c.req.valid('param');
        await commitAudited(
          c,
          async (tx) => {
            const result = await crm.setCrmArchived(tx, target.entity, id, archived);
            if (result === 'not_found') throw notFound();
            if (result === 'unchanged')
              throw new HTTPException(409, {
                message: archived ? 'Already archived' : 'Not archived',
              });
            return result;
          },
          () => ({
            resourceType: target.resourceType,
            resourceId: id,
            action: archived ? 'archived' : 'restored',
          }),
        );
        return c.json({ success: true as const, data: { id, archived } }, 200);
      },
    );
  }
}

export default app;
