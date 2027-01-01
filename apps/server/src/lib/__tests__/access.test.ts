import { describe, expect, it } from 'vitest';
import {
  ADMIN_ROLES,
  canIssueRefunds,
  canViewPlatformRevenue,
  isAdminRole,
  isFleetOperator,
} from '../access.js';
import type { ApiAuthUser } from '../api-roles.js';

// ---------------------------------------------------------------------------
// isAdminRole — server-side admin/owner gate for admin-gated REST routes.
// ---------------------------------------------------------------------------
describe('isAdminRole', () => {
  it('grants the canonical owner DB role', () => {
    // Per #1219 an owner account carries DB role='owner'. This is the gap the
    // pre-consolidation per-route Sets (['admin','super-admin']) missed.
    expect(isAdminRole('owner')).toBe(true);
  });

  it('grants the legacy admin role', () => {
    expect(isAdminRole('admin')).toBe(true);
  });

  it('grants the app-layer super-admin value (kept for parity)', () => {
    expect(isAdminRole('super-admin')).toBe(true);
  });

  it('denies non-admin DB roles', () => {
    expect(isAdminRole('editor')).toBe(false);
    expect(isAdminRole('viewer')).toBe(false);
    expect(isAdminRole('contributor')).toBe(false);
    expect(isAdminRole('agent')).toBe(false);
  });

  it('denies null / undefined / empty role', () => {
    expect(isAdminRole(null)).toBe(false);
    expect(isAdminRole(undefined)).toBe(false);
    expect(isAdminRole('')).toBe(false);
  });

  it('exposes the underlying role set', () => {
    expect(ADMIN_ROLES.has('owner')).toBe(true);
    expect(ADMIN_ROLES.has('editor')).toBe(false);
  });
});

describe('isFleetOperator', () => {
  const operator: ApiAuthUser = {
    id: 'op-1',
    role: 'admin',
    emailVerified: true,
    _json: { roles: ['super-admin'] },
  };

  it('grants a verified platform operator', () => {
    expect(isFleetOperator(operator)).toBe(true);
  });

  it('denies a tenant owner even when DB role is owner', () => {
    expect(isFleetOperator({ id: 't1', role: 'owner', emailVerified: true })).toBe(false);
  });

  it('denies a tenant admin promoted from membership owner', () => {
    expect(isFleetOperator({ id: 't2', role: 'admin', emailVerified: true })).toBe(false);
  });

  it('denies null / undefined', () => {
    expect(isFleetOperator(null)).toBe(false);
    expect(isFleetOperator(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// canIssueRefunds / canViewPlatformRevenue
// ---------------------------------------------------------------------------
describe('canIssueRefunds', () => {
  const customerAdmin: ApiAuthUser = {
    id: 'c1',
    role: 'admin',
    emailVerified: true,
    _json: {},
  };
  const owner: ApiAuthUser = { id: 'o1', role: 'owner', emailVerified: true };
  const operator: ApiAuthUser = {
    id: 'op',
    role: 'viewer',
    emailVerified: true,
    _json: { roles: ['super-admin'] },
  };

  it('allows only the verified operator on hosted', () => {
    expect(canIssueRefunds(customerAdmin, 'hosted')).toBe(false);
    expect(canIssueRefunds(owner, 'hosted')).toBe(false);
    expect(canIssueRefunds(operator, 'hosted')).toBe(true);
  });

  it('fails closed to operator only when the mode is not explicit', () => {
    expect(canIssueRefunds(customerAdmin, null)).toBe(false);
    expect(canIssueRefunds(operator, null)).toBe(true);
  });

  it('keeps the install owner and admins on Forge', () => {
    expect(canIssueRefunds(customerAdmin, 'forge')).toBe(true);
    expect(canIssueRefunds(owner, 'forge')).toBe(true);
    expect(canIssueRefunds(operator, 'forge')).toBe(true);
    expect(canIssueRefunds({ id: 'e', role: 'editor' }, 'forge')).toBe(false);
  });

  it('denies an unverified super-admin on hosted and a missing user', () => {
    expect(canIssueRefunds({ ...operator, emailVerified: false }, 'hosted')).toBe(false);
    expect(canIssueRefunds(null, 'forge')).toBe(false);
  });
});

describe('canViewPlatformRevenue', () => {
  const admin: ApiAuthUser = { id: 'a', role: 'admin', emailVerified: true };
  const owner: ApiAuthUser = { id: 'o', role: 'owner', emailVerified: true };
  const operator: ApiAuthUser = {
    id: 'op',
    role: 'viewer',
    emailVerified: true,
    _json: { roles: ['super-admin'] },
  };

  it.each([
    'hosted',
    null,
  ] as const)('allows only the verified operator when mode is %s', (mode) => {
    expect(canViewPlatformRevenue(admin, mode)).toBe(false);
    expect(canViewPlatformRevenue(owner, mode)).toBe(false);
    expect(canViewPlatformRevenue(operator, mode)).toBe(true);
    expect(canViewPlatformRevenue({ ...operator, emailVerified: false }, mode)).toBe(false);
    expect(canViewPlatformRevenue(undefined, mode)).toBe(false);
  });

  it('keeps the install owner and admins on Forge', () => {
    expect(canViewPlatformRevenue(admin, 'forge')).toBe(true);
    expect(canViewPlatformRevenue(owner, 'forge')).toBe(true);
    expect(canViewPlatformRevenue(operator, 'forge')).toBe(true);
    expect(canViewPlatformRevenue({ id: 'e', role: 'editor' }, 'forge')).toBe(false);
    expect(canViewPlatformRevenue(undefined, 'forge')).toBe(false);
  });
});
