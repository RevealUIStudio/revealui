/**
 * Deployment-aware content authority for posts and media routes.
 *
 * On hosted deployments (and when the deployment mode is unset) only a verified
 * platform operator sees every tenant's posts and media. Everyone else sees
 * their own rows plus rows owned by members of accounts they actively own or
 * administer. Forge mode keeps install admin authority.
 */

import { getExplicitDeploymentMode } from '@revealui/core/deployment-mode';
import type { Database } from '@revealui/db/client';
import { getSiteContentActor } from '@revealui/db/queries/sites';
import * as userQueries from '@revealui/db/queries/users';
import { canAdministerAllContent, isPlatformSuperAdmin } from '@revealui/utils/validation';
import type { ContentVariables } from './index.js';

export interface ContentScope {
  isOperator: boolean;
  /** Owner ids in scope for a non-operator. Undefined for an operator (no restriction). */
  ownerIds?: string[];
}

export async function resolveContentOperator(
  db: Database,
  sessionUser: NonNullable<ContentVariables['user']>,
): Promise<boolean> {
  const mode = getExplicitDeploymentMode();
  const canonicalActor = await getSiteContentActor(db, sessionUser.id);
  return mode === 'forge'
    ? isPlatformSuperAdmin(canonicalActor) ||
        canAdministerAllContent(canonicalActor ?? sessionUser, mode)
    : isPlatformSuperAdmin(canonicalActor);
}

export async function resolveContentScope(
  db: Database,
  sessionUser: NonNullable<ContentVariables['user']>,
): Promise<ContentScope> {
  const isOperator = await resolveContentOperator(db, sessionUser);
  if (isOperator) return { isOperator };
  return {
    isOperator,
    ownerIds: await userQueries.listContentScopeUserIds(db, sessionUser.id),
  };
}

/** Whether a scoped caller may read or change a row owned by ownerId. */
export function scopeAllowsOwner(scope: ContentScope, ownerId: string | null | undefined): boolean {
  if (scope.isOperator) return true;
  if (!ownerId) return false;
  return (scope.ownerIds ?? []).includes(ownerId);
}
