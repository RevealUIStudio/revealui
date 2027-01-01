/**
 * Server-side admin/owner role gate.
 *
 * Single source of truth for "does this DB role grant admin-level access to
 * admin/owner-gated REST routes". Consolidates the per-route
 * `ADMIN_ROLES = new Set(['admin', 'super-admin'])` guards that previously
 * lived inline in content/users, admin/coordination, and admin/inference-config.
 *
 * The gate input is the DB `role` column (users_role_check:
 * owner/admin/editor/viewer/agent/contributor). An owner account carries DB
 * role='owner' (canonical per #1219), so 'owner' MUST grant admin-level access
 * alongside the legacy 'admin'.
 *
 * 'super-admin' is an app-layer role — it lives in `_json.roles`, not the DB
 * `role` column, so it never appears as a DB `role` value in practice. It is
 * kept in the set for parity with the pre-existing route guards this
 * consolidates (harmless: no real DB row carries it).
 *
 * Mirrors apps/admin/src/lib/access/roles/isAdminRole.ts on the admin side.
 */

import { type DeploymentMode, getExplicitDeploymentMode } from '@revealui/core/deployment-mode';
import {
  canAdministerAllContent as canAdministerContentForDeployment,
  isAdminRole,
} from '@revealui/utils/validation';
import { type ApiAuthUser, isPlatformSuperAdmin } from './api-roles.js';

/** DB roles that grant admin-level access to admin/owner-gated server routes. */
export { ADMIN_ROLES, isAdminRole } from '@revealui/utils/validation';

/**
 * Fleet-wide operator surfaces (logs, margin). Tenant owner/admin is not
 * enough — membership owners are auto-promoted to shell admin and must not
 * read other accounts.
 */
export function isFleetOperator(user: ApiAuthUser | null | undefined): boolean {
  return isPlatformSuperAdmin(user);
}

/** AUTH-001: hosted workspace seats do not confer platform content authority. */
export function canAdministerAllContent(user: ApiAuthUser | null | undefined): boolean {
  return canAdministerContentForDeployment(user, getExplicitDeploymentMode());
}

/**
 * Stripe refunds. On hosted (and when the deployment mode is not explicit)
 * only the verified platform operator may issue refunds. On self-hosted Forge
 * the install owner and admins keep refunding their own payments, and the
 * operator is allowed as well.
 */
export function canIssueRefunds(
  user: ApiAuthUser | null | undefined,
  mode: DeploymentMode | null = getExplicitDeploymentMode(),
): boolean {
  if (!user) return false;
  if (isFleetOperator(user)) return true;
  return mode === 'forge' && isAdminRole(user.role);
}

/**
 * Revenue metrics. On hosted (and when the deployment mode is not explicit)
 * only the verified platform operator may read them. On self-hosted Forge
 * the install owner and admins keep access to their own revenue.
 */
export function canViewPlatformRevenue(
  user: ApiAuthUser | null | undefined,
  mode: DeploymentMode | null = getExplicitDeploymentMode(),
): boolean {
  return canIssueRefunds(user, mode);
}
