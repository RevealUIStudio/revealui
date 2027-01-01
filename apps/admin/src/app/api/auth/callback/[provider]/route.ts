/**
 * OAuth Callback Route  -  GET /api/auth/callback/[provider]
 *
 * Handles the redirect from the OAuth provider. Verifies state, exchanges
 * the code for an access token, upserts the user, and creates a session.
 *
 * Account linking consent: When an existing user with the same email is found,
 * the user is redirected to a consent page. When they confirm, the OAuth flow
 * is re-initiated with linkConsent=true in the state, which allows linking.
 */

import {
  admitFreeIntake,
  auditLoginSuccess,
  ensureFreeSignupEntitlement,
  exchangeCode,
  fetchProviderUser,
  isSignupAllowed,
  OAuthAccountConflictError,
  readUsersRole,
  rotateSession,
  upsertOAuthUser,
  verifyOAuthState,
} from '@revealui/auth/server';
import { getMaxUsers, initializeLicense } from '@revealui/core/license';
import { getClient } from '@revealui/db';
import { getOAuthAccountByProviderUser } from '@revealui/db/queries/oauth-accounts';
import { countActiveUsers } from '@revealui/db/queries/users';
import { logger } from '@revealui/utils/logger';
import { type NextRequest, NextResponse } from 'next/server';
import { requestHostFromHeaders, sessionCookieDomain } from '@/lib/utils/session-cookies';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ALLOWED_PROVIDERS = ['google', 'github', 'vercel'] as const;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
): Promise<NextResponse> {
  const { provider } = await params;

  const baseUrl =
    process.env.NEXT_PUBLIC_APP_URL ??
    process.env.NEXT_PUBLIC_SERVER_URL ??
    'http://localhost:4000';

  const loginUrl = (error: string) =>
    NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(error)}`, baseUrl));

  if (!(ALLOWED_PROVIDERS as readonly string[]).includes(provider)) {
    return loginUrl('unknown_provider');
  }

  const code = request.nextUrl.searchParams.get('code');
  const state = request.nextUrl.searchParams.get('state');
  const stateCookie = request.cookies.get('oauth_state')?.value;

  const verified = verifyOAuthState(state, stateCookie);
  if (!verified) {
    return loginUrl('invalid_state');
  }

  try {
    const redirectUri = `${baseUrl}/api/auth/callback/${provider}`;
    const accessToken = await exchangeCode(
      provider,
      code ?? '',
      redirectUri,
      verified.codeVerifier,
    );
    const providerUser = await fetchProviderUser(provider, accessToken);

    // Look up the OAuth account once — reused for the closed-signup gate
    // (revealui#833) and the user-limit check (CR5-2) below. A DB failure
    // here propagates to the outer catch which returns oauth_error; that
    // is the right failure mode (refuse rather than skip the signup gate).
    const db = getClient();
    const existingOAuth = await getOAuthAccountByProviderUser(db, provider, providerUser.id);

    // Closed-signup gate for new OAuth signups (revealui#833). Pre-fix:
    // the OAuth callback bypassed isSignupAllowed entirely, silently
    // violating the default-closed contract from #787. New OAuth accounts
    // must pass the same allowlist check as local signups.
    if (!existingOAuth && providerUser.email && !isSignupAllowed(providerUser.email)) {
      return loginUrl('signup_restricted');
    }

    // Reject providers that returned no verified email for a new signup
    // (revealui#832). github.ts / google.ts return null when the email is
    // unverified — without this gate, upsertOAuthUser would create an
    // account with a null email which is unworkable for password reset,
    // notifications, etc.
    if (!(existingOAuth || providerUser.email)) {
      return loginUrl('verified_email_required');
    }

    // Allowlist check  -  leave OAUTH_ADMIN_EMAILS empty to allow any authenticated user
    const allowedEmails = (process.env.OAUTH_ADMIN_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);

    if (allowedEmails.length > 0 && !allowedEmails.includes(providerUser.email ?? '')) {
      return loginUrl('not_allowed');
    }

    // Enforce user limit for new OAuth signups (CR5-2).
    // Only check if this OAuth identity doesn't already map to a user. The
    // deployment-license cap is a self-hosted (Forge) concept; hosted admission
    // is per-account (GAP-260 P4-1 MODE / detectDeploymentMode).
    const { detectDeploymentMode } = await import('@revealui/core/deployment-mode');
    const isSelfHostedForge = detectDeploymentMode(process.env) === 'forge';
    try {
      await initializeLicense();
      const maxUsers = getMaxUsers();
      if (maxUsers !== Infinity && !existingOAuth && isSelfHostedForge) {
        const activeCount = await countActiveUsers(db);
        if (activeCount >= maxUsers) {
          return loginUrl('user_limit_reached');
        }
      }
    } catch (limitError) {
      // Log but don't block  -  allow OAuth login to proceed
      logger.warn('User limit check failed during OAuth callback', {
        provider,
        error: limitError instanceof Error ? limitError.message : String(limitError),
      });
    }

    // GAP-256 PR-3b: for net-new OAuth identities, admit before users insert (K13)
    let oauthAdmitCohort: {
      maxSites: number;
      maxUsers?: number | null;
      maxAgentTasks: number;
    } | null = null;
    if (!existingOAuth) {
      const admit = await admitFreeIntake({
        channel: 'free_signup',
        email: providerUser.email ?? undefined,
        payingIntent: { kind: 'none' },
      });
      if (admit.decision === 'waitlist') {
        if (admit.waitlistToken) {
          const url = new URL('/login', baseUrl);
          url.searchParams.set('waitlisted', '1');
          url.searchParams.set('token', admit.waitlistToken);
          return NextResponse.redirect(url);
        }
        return loginUrl('waitlisted');
      }
      oauthAdmitCohort = admit.cohortLimits;
    }

    // Pass linkConsent from the signed state  -  when true, the user has
    // explicitly consented to link their OAuth account to the existing
    // local account with the same email.
    const user = await upsertOAuthUser(provider, providerUser, {
      linkConsent: verified.linkConsent,
    });

    // Free@t0 for newly created OAuth users only
    if (oauthAdmitCohort && user.id) {
      try {
        await ensureFreeSignupEntitlement({
          userId: user.id,
          cohortLimits: oauthAdmitCohort,
          displayName: providerUser.name ?? 'RevealUI',
        });
      } catch (entErr) {
        logger.error('Failed free entitlement@t0 after OAuth signup (non-fatal)', {
          userId: user.id,
          error: entErr instanceof Error ? entErr.message : String(entErr),
        });
      }
    }

    const userAgent = request.headers.get('user-agent') ?? undefined;
    const ipAddress =
      request.headers.get('x-real-ip') ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      undefined;

    const { token } = await rotateSession(user.id, { userAgent, ipAddress, persistent: true });

    // Login receipt (GAP-338 dogfood): password signIn already emits; OAuth did not.
    await auditLoginSuccess(user.id, ipAddress ?? 'unknown', userAgent ?? 'unknown');

    // Resolve redirectTo: reject cross-origin URLs to prevent open redirect.
    // startsWith('/') is insufficient  -  paths like /..//..//attacker.com pass.
    let redirectTo = '/';
    try {
      const resolved = new URL(verified.redirectTo, baseUrl);
      const base = new URL(baseUrl);
      if (resolved.hostname === base.hostname) {
        redirectTo = resolved.pathname + resolved.search;
      }
    } catch {
      // Invalid URL  -  fall back to /admin
    }

    const response = NextResponse.redirect(new URL(redirectTo, baseUrl));

    // Set role cookie for proxy.ts role-aware gate (defense-in-depth).
    // Re-read after createSession shell repair (GAP-473 membership owner).
    let userRole = (user as { role?: string }).role ?? 'viewer';
    try {
      const repairedRole = await readUsersRole(getClient(), user.id);
      if (repairedRole) userRole = repairedRole;
    } catch {
      // Fall back to upsertOAuthUser role if DB re-read fails
    }
    const requestHost = requestHostFromHeaders((name) => request.headers.get(name));
    response.cookies.set('revealui-role', userRole, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7,
      domain: sessionCookieDomain({ requestHost }),
    });

    response.cookies.set('revealui-session', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24, // 1 day (matches DB session expiry)
      domain: sessionCookieDomain({ logIfMissing: true, requestHost }),
    });

    response.cookies.delete('oauth_state');
    return response;
  } catch (err) {
    if (err instanceof OAuthAccountConflictError) {
      // Redirect to login with consent prompt params.
      // The login page will show: "An account with this email exists. Link your {provider} account?"
      // When the user confirms, it re-initiates OAuth with linkConsent=true.
      const consentParams = new URLSearchParams({
        error: 'account_exists',
        link_provider: provider,
        link_email: err.email,
      });
      return NextResponse.redirect(new URL(`/login?${consentParams.toString()}`, baseUrl));
    }
    logger.error('OAuth callback error', { provider, error: err });
    return loginUrl('oauth_error');
  }
}
