/**
 * Resource Limit Middleware for Hono API
 *
 * Sites are limited by root domains and subdomains. Team seats are unlimited
 * on every plan.
 *
 * R5-C3: Limits are account-aware: if a user belongs to an account,
 * content is counted across the account.
 */

import { getMaxUsers } from '@revealui/core/license';
import type { DatabaseClient } from '@revealui/db';
import type { sites, users } from '@revealui/db/schema';
import { count, eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { assertSiteWithinPlan } from '../lib/content-plan-limits.js';

type ContentDatabase = Parameters<typeof assertSiteWithinPlan>[0];

import { detectDeploymentMode, type EnvMap } from '../lib/validate-startup.js';

/**
 * Enforce site creation limits based on the current plan.
 * Must be placed AFTER dbMiddleware and authMiddleware({ required: true }).
 */
export const enforceSiteLimit = (_getSitesTable: () => typeof sites): MiddlewareHandler => {
  return async (c, next) => {
    const db = c.get('db') as DatabaseClient | undefined;
    const user = c.get('user') as { id: string } | undefined;

    if (!(db && user)) {
      throw new HTTPException(401, { message: 'Authentication required' });
    }

    let body: { settings?: unknown; domain?: unknown; status?: unknown } = {};
    try {
      const parsed: unknown = await c.req.raw.clone().json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as typeof body;
      }
    } catch {
      // The route validates the body. Count the request as a site without a domain.
    }

    let settings = body.settings;
    if (typeof body.domain === 'string' && body.domain.length > 0) {
      const base =
        settings && typeof settings === 'object' && !Array.isArray(settings)
          ? (settings as Record<string, unknown>)
          : {};
      settings = { ...base, domain: body.domain };
    }

    await assertSiteWithinPlan(db as unknown as ContentDatabase, user.id, {
      settings,
      status: typeof body.status === 'string' ? body.status : undefined,
    });

    await next();
  };
};

/**
 * Enforce user creation limit based on the current license.
 * Must be placed AFTER dbMiddleware.
 */
export const enforceUserLimit = (getUsersTable: () => typeof users): MiddlewareHandler => {
  return async (c, next) => {
    if (detectDeploymentMode(process.env as EnvMap) !== 'forge') {
      await next();
      return;
    }

    const db = c.get('db') as DatabaseClient | undefined;

    if (!db) {
      throw new HTTPException(500, { message: 'Database not available' });
    }

    const usersTable = getUsersTable();
    const max = getMaxUsers();

    if (max === Number.POSITIVE_INFINITY) {
      await next();
      return;
    }

    const result = await db
      .select({ count: count() })
      .from(usersTable)
      .where(eq(usersTable.status, 'active'));

    const currentCount = result[0]?.count ?? 0;

    if (currentCount >= max) {
      throw new HTTPException(403, {
        message: `Team seat limit reached (${currentCount}/${max}).`,
      });
    }

    await next();
  };
};
