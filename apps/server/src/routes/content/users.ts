/**
 * User CRUD routes (admin-facing)
 *
 * GET    /users       -  List users with pagination (admin-only)
 * GET    /users/:id   -  Get user by ID (admin or self)
 * PATCH  /users/:id   -  Update user (admin or self, restricted fields)
 * DELETE /users/:id   -  Soft-delete user (admin-only)
 *
 * No POST  -  users are created via auth signup flows.
 *
 * Returns the paginated envelope format expected by the admin dashboard panel:
 *   { docs, totalDocs, totalPages, page, limit, ... }
 */

import { UserRoleSchema } from '@revealui/contracts';
import { getExplicitDeploymentMode } from '@revealui/core/deployment-mode';
import { logger } from '@revealui/core/observability/logger';
import { audit, getClientIp } from '@revealui/core/security';
import type { Database } from '@revealui/db/client';
import { getSiteContentActor } from '@revealui/db/queries/sites';
import * as userQueries from '@revealui/db/queries/users';
import { createRoute, OpenAPIHono, z } from '@revealui/openapi';
import { canAdministerAllContent, isPlatformSuperAdmin } from '@revealui/utils/validation';
import { HTTPException } from 'hono/http-exception';
import { isAdminRole } from '../../lib/access.js';
import { ErrorSchema, IdParam } from '../_helpers/content-schemas.js';
import { dateToString, nullableDateToString } from '../_helpers/serialize.js';
import type { ContentVariables } from './index.js';

const app = new OpenAPIHono<{ Variables: ContentVariables }>();

// =============================================================================
// Constants
// =============================================================================

/**
 * Fields that must NEVER be returned in API responses.
 * These contain authentication secrets or tokens.
 */
const SENSITIVE_FIELDS = new Set([
  'password',
  'mfaSecret',
  'mfaBackupCodes',
  'emailVerificationToken',
  'stripeCustomerId',
]);

// =============================================================================
// Schemas
// =============================================================================

const UserSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    type: z.string(),
    role: z.string(),
    status: z.string(),
    emailVerified: z.boolean(),
    mfaEnabled: z.boolean(),
    createdAt: z.string().openapi({ type: 'string', format: 'date-time' }),
    updatedAt: z.string().openapi({ type: 'string', format: 'date-time' }),
    lastActiveAt: z.string().nullable().openapi({ type: 'string', format: 'date-time' }),
  })
  .openapi('User');

const PaginatedUsersSchema = z.object({
  success: z.literal(true),
  data: z.array(UserSchema),
  docs: z.array(UserSchema).openapi({ description: 'Alias for data (admin dashboard compat)' }),
  totalDocs: z.number(),
  totalPages: z.number(),
  page: z.number(),
  limit: z.number(),
  pagingCounter: z.number(),
  hasPrevPage: z.boolean(),
  hasNextPage: z.boolean(),
  prevPage: z.number().nullable(),
  nextPage: z.number().nullable(),
});

const UserListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  status: z.string().optional(),
  role: z.string().optional(),
  search: z.string().optional(),
});

type SerializedUser = z.infer<typeof UserSchema>;

// =============================================================================
// Serialization
// =============================================================================

function serializeUser(
  user: NonNullable<Awaited<ReturnType<typeof userQueries.getUserById>>>,
): SerializedUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email ?? null,
    avatarUrl: user.avatarUrl ?? null,
    type: user.type,
    role: user.role,
    status: user.status,
    emailVerified: user.emailVerified,
    mfaEnabled: user.mfaEnabled,
    createdAt: dateToString(user.createdAt),
    updatedAt: dateToString(user.updatedAt),
    lastActiveAt: nullableDateToString(user.lastActiveAt),
  };
}

// =============================================================================
// Authority Helpers
// =============================================================================

async function resolveUserManagementAuthority(
  db: Database,
  sessionUser: NonNullable<ContentVariables['user']>,
) {
  const mode = getExplicitDeploymentMode();
  const canonicalActor = await getSiteContentActor(db, sessionUser.id);
  const isOperator =
    mode === 'forge'
      ? isPlatformSuperAdmin(canonicalActor) ||
        canAdministerAllContent(canonicalActor ?? sessionUser, mode)
      : isPlatformSuperAdmin(canonicalActor);
  return { mode, canonicalActor, isOperator };
}

function isProtectedAccountRow(user: {
  role?: string | null;
  emailVerified?: boolean | null;
  _json?: unknown;
}): boolean {
  return user.role === 'owner' || user.role === 'super-admin' || isPlatformSuperAdmin(user);
}

// =============================================================================
// Routes
// =============================================================================

// GET /users  -  paginated list (admin-only)
app.openapi(
  createRoute({
    method: 'get',
    path: '/users',
    tags: ['content'],
    summary: 'List users (admin-only)',
    request: { query: UserListQuery },
    responses: {
      200: {
        content: { 'application/json': { schema: PaginatedUsersSchema } },
        description: 'Paginated user list',
      },
    },
  }),
  async (c) => {
    const user = c.get('user');
    if (!user) throw new HTTPException(401, { message: 'Authentication required' });

    const db = c.get('db');
    const { isOperator } = await resolveUserManagementAuthority(db, user);
    if (!(isOperator || isAdminRole(user.role))) {
      throw new HTTPException(403, { message: 'Admin access required' });
    }

    const { page, limit, status, role, search } = c.req.valid('query');
    const offset = (page - 1) * limit;
    const scope = isOperator ? {} : { managedByUserId: user.id };

    const [docs, totalDocs] = await Promise.all([
      userQueries.getAllUsers(db, { ...scope, status, role, search, limit, offset }),
      userQueries.countUsers(db, { ...scope, status, role, search }),
    ]);

    const totalPages = Math.ceil(totalDocs / limit);

    const serialized = docs.map(serializeUser);

    return c.json(
      {
        success: true as const,
        data: serialized,
        docs: serialized,
        totalDocs,
        totalPages,
        page,
        limit,
        pagingCounter: offset + 1,
        hasPrevPage: page > 1,
        hasNextPage: page < totalPages,
        prevPage: page > 1 ? page - 1 : null,
        nextPage: page < totalPages ? page + 1 : null,
      },
      200,
    );
  },
);

// GET /users/:id  -  get single user (admin or self)
app.openapi(
  createRoute({
    method: 'get',
    path: '/users/{id}',
    tags: ['content'],
    summary: 'Get a user by ID',
    request: { params: IdParam },
    responses: {
      200: {
        content: {
          'application/json': { schema: z.object({ success: z.literal(true), data: UserSchema }) },
        },
        description: 'User found',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not found' },
    },
  }),
  async (c) => {
    const sessionUser = c.get('user');
    if (!sessionUser) throw new HTTPException(401, { message: 'Authentication required' });

    const { id } = c.req.valid('param');

    const db = c.get('db');
    if (sessionUser.id !== id) {
      // Canonical verified platform operators may read any user,
      // including an operator whose account-wide role is viewer.
      const { isOperator } = await resolveUserManagementAuthority(db, sessionUser);
      if (!isOperator) {
        if (!isAdminRole(sessionUser.role)) {
          throw new HTTPException(403, { message: 'Forbidden' });
        }
        const inManagedAccounts = await userQueries.isUserInManagedAccounts(db, sessionUser.id, id);
        if (!inManagedAccounts) {
          throw new HTTPException(403, { message: 'Forbidden' });
        }
      }
    }

    const user = await userQueries.getUserById(db, id);
    if (!user) throw new HTTPException(404, { message: 'User not found' });

    return c.json({ success: true as const, data: serializeUser(user) }, 200);
  },
);

// PATCH /users/:id  -  update user (admin or self, restricted fields)
app.openapi(
  createRoute({
    method: 'patch',
    path: '/users/{id}',
    tags: ['content'],
    summary: 'Update a user',
    request: {
      params: IdParam,
      body: {
        content: {
          'application/json': {
            schema: z.object({
              name: z.string().min(1).max(200).optional(),
              email: z.string().email().optional(),
              role: UserRoleSchema.optional(),
              status: z.string().optional(),
              avatarUrl: z.string().nullable().optional(),
            }),
          },
        },
      },
    },
    responses: {
      200: {
        content: {
          'application/json': { schema: z.object({ success: z.literal(true), data: UserSchema }) },
        },
        description: 'User updated',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not found' },
      409: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Owned domain cleanup required',
      },
    },
  }),
  async (c) => {
    const sessionUser = c.get('user');
    if (!sessionUser) throw new HTTPException(401, { message: 'Authentication required' });

    const { id } = c.req.valid('param');
    const isSelf = sessionUser.id === id;
    const db = c.get('db');
    const { isOperator } = await resolveUserManagementAuthority(db, sessionUser);
    const isAdmin = isOperator || isAdminRole(sessionUser.role);

    if (!isSelf) {
      if (!isAdmin) {
        throw new HTTPException(403, { message: 'Forbidden' });
      }
      if (!isOperator) {
        const inManagedAccounts = await userQueries.isUserInManagedAccounts(db, sessionUser.id, id);
        if (!inManagedAccounts) {
          throw new HTTPException(403, { message: 'Forbidden' });
        }
      }
    }

    const existing = await userQueries.getUserById(db, id);
    if (!existing) throw new HTTPException(404, { message: 'User not found' });

    // Only platform operators may modify owner or operator rows.
    if (!isOperator && isProtectedAccountRow(existing)) {
      throw new HTTPException(403, {
        message: 'Only platform operators can modify owner or operator accounts',
      });
    }

    const body = c.req.valid('json');

    // Non-admins cannot change role or status
    if (!isAdmin && (body.role !== undefined || body.status !== undefined)) {
      throw new HTTPException(403, { message: 'Only admins can change role or status' });
    }

    // Non-operators cannot grant owner, admin, or super-admin roles
    if (
      !isOperator &&
      body.role !== undefined &&
      isAdminRole(body.role) &&
      (!isSelf || body.role !== existing.role)
    ) {
      throw new HTTPException(403, {
        message: 'Only platform operators can grant owner or admin roles',
      });
    }

    const normalizedNextEmail = body.email?.trim();
    const emailChanged =
      normalizedNextEmail !== undefined &&
      normalizedNextEmail.toLowerCase() !== (existing.email ?? '').trim().toLowerCase();

    // Non-operators cannot change another user's email
    if (emailChanged && !isSelf && !isOperator) {
      throw new HTTPException(403, {
        message: 'Only platform operators can change another user email',
      });
    }

    if (body.status === 'deleted')
      await userQueries.assertUserDomainCleanupComplete(db, id).catch((error: unknown) => {
        if (
          error instanceof Error &&
          'code' in error &&
          error.code === 'SITE_DOMAIN_CLEANUP_REQUIRED'
        )
          throw new HTTPException(409, { message: error.message });
        throw error;
      });

    // Owner soft-cap: gate promotions *into* the 'owner' role (not demotions
    // or no-op writes). See userQueries.OWNER_SOFT_CAP for rationale.
    if (body.role === 'owner' && existing.role !== 'owner') {
      try {
        await userQueries.assertOwnerSlotAvailable(db);
      } catch (err) {
        if (err instanceof userQueries.OwnerSlotError) {
          throw new HTTPException(409, { message: err.message });
        }
        throw err;
      }
    }

    // Strip any sensitive fields that might sneak through
    const sanitized: Record<string, unknown> = Object.fromEntries(
      Object.entries(body).filter(
        ([key]) => !SENSITIVE_FIELDS.has(key) && (emailChanged || key !== 'email'),
      ),
    );
    if (emailChanged) {
      sanitized.email = normalizedNextEmail;
      sanitized.emailVerified = false;
      sanitized.emailVerificationToken = null;
      sanitized.emailVerificationTokenExpiresAt = null;
    }

    const rawSessionId = c.get('session')?.id;
    const exceptSessionId =
      isSelf && rawSessionId && rawSessionId !== 'device-token' ? rawSessionId : undefined;

    const nextRole = typeof sanitized.role === 'string' ? sanitized.role : undefined;
    if (nextRole === undefined || nextRole === existing.role) {
      const updated = await userQueries.updateUser(db, id, sanitized).catch(rethrowDomainCleanup);
      if (!updated) throw new HTTPException(404, { message: 'User not found' });
      if (emailChanged) {
        await userQueries.revokeCredentialsAfterEmailChange(db, id, { exceptSessionId });
      }
      return c.json({ success: true as const, data: serializeUser(updated) }, 200);
    }

    const ip = getClientIp(c.req.raw);
    const requestId = c.get('requestId') || boundedRequestIdHeader(c.req.header('x-request-id'));
    const roleEvent = {
      type: 'role.assign' as const,
      severity: 'high' as const,
      actor: {
        id: sessionUser.id,
        type: 'user' as const,
        ...(ip !== 'unknown' ? { ip } : {}),
      },
      resource: {
        type: 'user',
        id: existing.id,
      },
      action: 'role.assign',
      changes: {
        before: { role: existing.role },
        after: { role: nextRole },
      },
      metadata: {
        oldRole: existing.role,
        newRole: nextRole,
        ...(requestId ? { requestId } : {}),
      },
    };

    // Drivers that support transactions insert the audit row and update the
    // user in one transaction, so a failed update rolls the audit row back.
    // The stateless HTTP driver rejects transaction() before the callback
    // ("No transactions support in neon-http driver"). A signed append needs
    // nextval and then INSERT, and it cannot join a transaction that driver
    // does not have. That path records a pending row, applies the update, then
    // records a success or failure row.
    try {
      const updated = await withRoleTransaction(db, async (tx) => {
        try {
          await audit.log({ ...roleEvent, result: 'success' }, { db: tx });
        } catch (err) {
          throw auditWriteHttpError(err);
        }
        const row = await userQueries.updateUser(tx, id, sanitized).catch(rethrowDomainCleanup);
        if (!row) throw new HTTPException(404, { message: 'User not found' });
        if (emailChanged) {
          await userQueries.revokeCredentialsAfterEmailChange(tx, id, { exceptSessionId });
        }
        return row;
      });
      return c.json({ success: true as const, data: serializeUser(updated) }, 200);
    } catch (err) {
      if (!(err instanceof TransactionUnavailable)) throw err;
    }

    try {
      await audit.log({ ...roleEvent, result: 'pending' });
    } catch (err) {
      throw auditWriteHttpError(err);
    }

    let updated: Awaited<ReturnType<typeof userQueries.updateUser>>;
    try {
      updated = await userQueries.updateUser(db, id, sanitized);
    } catch (err) {
      await recordRoleOutcome(roleEvent, 'failure', err);
      rethrowDomainCleanup(err);
    }
    if (!updated) {
      await recordRoleOutcome(roleEvent, 'failure');
      throw new HTTPException(404, { message: 'User not found' });
    }

    try {
      await audit.log({ ...roleEvent, result: 'success' });
    } catch (err) {
      try {
        await userQueries.updateUser(db, id, { role: existing.role });
      } catch (revertErr) {
        logger.error(
          'Role restore failed after the success audit write failed',
          revertErr instanceof Error ? revertErr : new Error(String(revertErr)),
        );
      }
      await recordRoleOutcome(roleEvent, 'failure', err);
      throw auditWriteHttpError(err);
    }

    if (emailChanged) {
      await userQueries.revokeCredentialsAfterEmailChange(db, id, { exceptSessionId });
    }

    return c.json({ success: true as const, data: serializeUser(updated) }, 200);
  },
);

function rethrowDomainCleanup(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === 'SITE_DOMAIN_CLEANUP_REQUIRED') {
    throw new HTTPException(409, { message: error.message });
  }
  throw error;
}

// DELETE /users/:id  -  soft-delete (admin-only)
app.openapi(
  createRoute({
    method: 'delete',
    path: '/users/{id}',
    tags: ['content'],
    summary: 'Delete a user (soft-delete)',
    request: { params: IdParam },
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({ success: z.literal(true), message: z.string() }),
          },
        },
        description: 'User deleted',
      },
      404: { content: { 'application/json': { schema: ErrorSchema } }, description: 'Not found' },
      409: {
        content: { 'application/json': { schema: ErrorSchema } },
        description: 'Owned domain cleanup required',
      },
    },
  }),
  async (c) => {
    const sessionUser = c.get('user');
    if (!sessionUser) throw new HTTPException(401, { message: 'Authentication required' });

    const db = c.get('db');
    const { isOperator } = await resolveUserManagementAuthority(db, sessionUser);
    if (!(isOperator || isAdminRole(sessionUser.role))) {
      throw new HTTPException(403, { message: 'Admin access required' });
    }

    const { id } = c.req.valid('param');

    // Prevent self-deletion
    if (sessionUser.id === id) {
      throw new HTTPException(400, { message: 'Cannot delete your own account' });
    }

    if (!isOperator) {
      const inManagedAccounts = await userQueries.isUserInManagedAccounts(db, sessionUser.id, id);
      if (!inManagedAccounts) {
        throw new HTTPException(403, { message: 'Forbidden' });
      }
    }

    const existing = await userQueries.getUserById(db, id);
    if (!existing) throw new HTTPException(404, { message: 'User not found' });

    if (!isOperator && isProtectedAccountRow(existing)) {
      throw new HTTPException(403, {
        message: 'Only platform operators can delete owner or operator accounts',
      });
    }

    await userQueries.deleteUser(db, id).catch((error: unknown) => {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'SITE_DOMAIN_CLEANUP_REQUIRED'
      )
        throw new HTTPException(409, { message: error.message });
      throw error;
    });
    return c.json({ success: true as const, message: 'User deleted' }, 200);
  },
);

/** Inbound request id when middleware did not set one. Capped so a huge header cannot land in the audit payload. */
function boundedRequestIdHeader(header: string | undefined): string | undefined {
  if (!header || header.length === 0 || header.length > 128) return undefined;
  return header;
}

class TransactionUnavailable extends Error {
  constructor() {
    super('Transaction unavailable');
    this.name = 'TransactionUnavailable';
  }
}

const HTTP_DRIVER_NO_TRANSACTION = 'No transactions support in neon-http driver';

function isHttpDriverWithoutTransactions(err: unknown): boolean {
  return err instanceof Error && err.message.includes(HTTP_DRIVER_NO_TRANSACTION);
}

async function withRoleTransaction<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  const run = (db as { transaction?: (callback: (tx: Database) => Promise<T>) => Promise<T> })
    .transaction;
  if (typeof run !== 'function') throw new TransactionUnavailable();
  let started = false;
  try {
    return await run.call(db, async (tx) => {
      started = true;
      return fn(tx);
    });
  } catch (err) {
    if (!started && isHttpDriverWithoutTransactions(err)) throw new TransactionUnavailable();
    throw err;
  }
}

function auditWriteHttpError(err: unknown): HTTPException {
  const error = err instanceof Error ? err : new Error(String(err));
  logger.error('Role change audit write failed', error);
  return new HTTPException(500, { message: 'Audit write failed' });
}

type RoleAssignEvent = {
  type: 'role.assign';
  severity: 'high';
  actor: { id: string; type: 'user'; ip?: string };
  resource: { type: string; id: string };
  action: string;
  changes: { before: { role: string }; after: { role: string } };
  metadata: { oldRole: string; newRole: string; requestId?: string };
};

async function recordRoleOutcome(
  roleEvent: RoleAssignEvent,
  result: 'failure',
  cause?: unknown,
): Promise<void> {
  if (cause !== undefined) {
    logger.error(
      'Role change was not applied',
      cause instanceof Error ? cause : new Error(String(cause)),
    );
  }
  try {
    await audit.log({ ...roleEvent, result });
  } catch (err) {
    logger.error(
      'Role change failure outcome was not recorded',
      err instanceof Error ? err : new Error(String(err)),
    );
  }
}

export default app;
