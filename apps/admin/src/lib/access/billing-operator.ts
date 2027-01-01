import { getExplicitDeploymentMode } from '@revealui/core/deployment-mode';
import { isAdminRole, isPlatformSuperAdmin } from '@revealui/utils/validation';

/** Minimal session user shape used by the billing page gates. */
export interface BillingPageUser {
  role?: string | null;
  emailVerified?: boolean | null;
  _json?: unknown;
}

/**
 * Refunds page. Mirrors apps/server canIssueRefunds: on hosted (and when the
 * deployment mode is not explicit) only the verified platform operator may
 * open it. On self-hosted Forge the install owner and admins keep access.
 * The API route is the primary check; this only controls what the page shows.
 */
export function canOpenRefundsPage(user: BillingPageUser | null | undefined): boolean {
  if (!user) return false;
  if (isPlatformSuperAdmin(user)) return true;
  return getExplicitDeploymentMode() === 'forge' && isAdminRole(user.role);
}

/** Revenue page. Mirrors apps/server canViewPlatformRevenue. */
export function canOpenRevenuePage(user: BillingPageUser | null | undefined): boolean {
  return canOpenRefundsPage(user);
}
