/**
 * Session Cookie Helpers
 *
 * Shared attribute derivation for the auth cookies set at sign-in and
 * cleared at sign-out.
 *
 * Cookie identity is (name, domain, path): a deletion cookie only matches
 * what sign-in set when it carries the SAME domain and path attributes.
 * Sign-in sets `revealui-session` / `revealui-role` with
 * `domain: SESSION_COOKIE_DOMAIN` in production (cross-subdomain auth), so a
 * host-only delete is a browser-level no-op and the user stays signed in.
 */

import { isHostedDeployment } from '@revealui/core/deployment-mode';
import { sessionCookieDomainForHost } from '@revealui/core/session-cookie-domain';

export { requestHostFromHeaders } from '@revealui/core/session-cookie-domain';

import { logger } from '@revealui/utils/logger';
import type { NextResponse } from 'next/server';

export const SESSION_COOKIE = 'revealui-session';
export const ROLE_COOKIE = 'revealui-role';
export const MUST_ROTATE_COOKIE = 'revealui-must-rotate';

export interface SessionCookieDomainOptions {
  /**
   * Log an error when the variable is missing in production. The session
   * cookie SET sites opt in (a host-only session cookie silently breaks
   * cross-subdomain auth); the role-hint sites and sign-out stay silent.
   * Not logged for a staging host: that host resolves its own domain.
   */
  logIfMissing?: boolean;
  /**
   * Public request host (`Host`, else `X-Forwarded-Host`).
   * `staging.revealui.com` and `*.staging.revealui.com` resolve to
   * `staging.revealui.com`. Any other host, including omitted, keeps
   * `SESSION_COOKIE_DOMAIN` exactly.
   */
  requestHost?: string | null;
}

/**
 * Domain attribute for the session/role cookies, mirroring the sign-in
 * derivation: `SESSION_COOKIE_DOMAIN` in production, host-only otherwise.
 * An empty string counts as unset so the cookie falls back to host-only
 * rather than carrying `domain=""`.
 *
 * A request host of `staging.revealui.com` or `*.staging.revealui.com`
 * resolves to `staging.revealui.com` instead of the configured production
 * domain. Any other host keeps `SESSION_COOKIE_DOMAIN` exactly.
 *
 * Unlike the sign-in session cookie, this never throws when the variable is
 * missing  -  sign-out must still clear whatever cookie the host actually
 * has, and the role-hint cookie is a defense-in-depth signal rather than the
 * security boundary. The sign-in session cookie uses
 * `requireSessionCookieDomain` instead.
 */
export function sessionCookieDomain(options?: SessionCookieDomainOptions): string | undefined {
  if (process.env.NODE_ENV !== 'production') {
    return undefined;
  }
  const configured = process.env.SESSION_COOKIE_DOMAIN || undefined;
  const resolved = sessionCookieDomainForHost(options?.requestHost, configured);
  if (options?.logIfMissing && resolved === undefined) {
    logger.error(
      'SESSION_COOKIE_DOMAIN env var is required in production  -  session cookie will not be set cross-subdomain',
    );
  }
  return resolved;
}

/**
 * Strict domain derivation for the sign-in session cookie: in production a
 * missing `SESSION_COOKIE_DOMAIN` throws, but ONLY on a RevealUI Studio
 * hosted-SaaS deployment (`isHostedDeployment()` — admin.revealui.com +
 * api.revealui.com sharing one auth cookie across subdomains). Every other
 * posture — a RevForge Fleet-branded kit or a plain OSS/unlicensed self-host
 * (GAP-430/GAP-440, no `REVEALUI_LICENSE_PRIVATE_KEY`) — runs single-host and
 * falls back to a host-only cookie, matching `sessionCookieDomain()`.
 *
 * This MUST use the same `isHostedDeployment()` signal as
 * `env-validation.ts`'s `isSaasHosted` check (which already exempts every
 * self-host posture from requiring `SESSION_COOKIE_DOMAIN` at boot). Before
 * GAP-446 this function used a narrower, unrelated `REVEALUI_FLEET_MODE`-only
 * exemption that never recognized a plain self-host — so a stranger's fresh
 * self-host deploy (no license key, no Fleet flag) passed boot-time validation
 * but threw on every successful sign-in at request time, turning a correct
 * login into a 500.
 */
export function requireSessionCookieDomain(options?: {
  requestHost?: string | null;
}): string | undefined {
  if (process.env.NODE_ENV !== 'production') {
    return undefined;
  }
  const configured = process.env.SESSION_COOKIE_DOMAIN || undefined;
  const resolved = sessionCookieDomainForHost(options?.requestHost, configured);
  if (resolved) return resolved;
  if (isHostedDeployment(process.env)) {
    throw new Error(
      'SESSION_COOKIE_DOMAIN env var is required in production for cross-subdomain auth on a RevealUI Studio hosted deployment',
    );
  }
  return undefined;
}

/** Default maxAge for role hint: 7 days (matches non-MFA sign-in). */
const ROLE_COOKIE_MAX_AGE_DEFAULT = 60 * 60 * 24 * 7;

/**
 * Set `revealui-role` for the proxy role-aware gate (admin-only paths like
 * /settings, /users). Must be set on every session-establishing response —
 * not only password sign-in. MFA verify/backup historically omitted this and
 * left MFA users on a session-only cookie: dashboard worked, Settings bounced
 * to /welcome?denied=admin.
 */
export function setRoleCookie(
  response: NextResponse,
  role: string | null | undefined,
  options?: { maxAge?: number; requestHost?: string | null },
): void {
  const userRole = role && role.length > 0 ? role : 'viewer';
  response.cookies.set(ROLE_COOKIE, userRole, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: options?.maxAge ?? ROLE_COOKIE_MAX_AGE_DEFAULT,
    domain: sessionCookieDomain({ requestHost: options?.requestHost }),
  });
}

/**
 * Expire the auth cookies with the same attributes they were set with:
 * `revealui-session` / `revealui-role` domain-scoped in production,
 * `revealui-must-rotate` host-only (it is set host-only at sign-in).
 */
export function clearSessionCookies(
  response: NextResponse,
  options?: { requestHost?: string | null },
): void {
  const expire = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    maxAge: 0,
    expires: new Date(0),
  };
  const domain = sessionCookieDomain({ requestHost: options?.requestHost });

  response.cookies.set(SESSION_COOKIE, '', { ...expire, domain });
  response.cookies.set(ROLE_COOKIE, '', { ...expire, domain });
  response.cookies.set(MUST_ROTATE_COOKIE, '', expire);
}
