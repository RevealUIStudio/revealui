/**
 * Sign Up API Route
 *
 * POST /api/auth/sign-up
 *
 * Creates a new user account.
 */

import { ensurePlatformOperatorEntitlement } from '@revealui/auth/platform-operator';
import {
  admitFreeIntake,
  ensureFreeSignupEntitlement,
  isSignupAllowed,
  signUp,
} from '@revealui/auth/server';
import { SignUpRequestContract } from '@revealui/contracts';
import { parseBuyablePerpetualLicenseSku } from '@revealui/contracts/pricing';
import { getMaxUsers, initializeLicense } from '@revealui/core/license';
import { getClient } from '@revealui/db';
import { countActiveUsers, updateUser } from '@revealui/db/queries/users';
import { users } from '@revealui/db/schema';
import { logger } from '@revealui/utils/logger';
import { count, eq, sql } from 'drizzle-orm';
import { type NextRequest, NextResponse } from 'next/server';
import { grantSuperAdminRoleById } from '@/lib/auth/roles';
import { getTosAcceptance } from '@/lib/auth/tos';
import { sendVerificationEmail } from '@/lib/email/verification';
import { withRateLimit } from '@/lib/middleware/rate-limit';
import { parseBillingInterval } from '@/lib/utils/billing-interval';
import {
  createApplicationErrorResponse,
  createErrorResponse,
  createValidationErrorResponse,
} from '@/lib/utils/error-response';
import { requestHostFromHeaders, sessionCookieDomain } from '@/lib/utils/session-cookies';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Early signup-closed gate.
 *
 * Returns true when the deployment has signup globally closed and no
 * whitelist is in effect — in that case we can 403 the request before
 * even parsing the body. Saves a body-validation round-trip for
 * RevForge customer kits (which run with both env vars unset, the
 * default-closed posture) and keeps the kit's auth surface from
 * leaking its schema to anonymous probes.
 *
 * When REVEALUI_SIGNUP_WHITELIST is set, signups MAY be allowed for
 * specific emails — we have to read the body to know. Those still
 * land in the deeper `isSignupAllowed(email)` check below.
 */
function isSignupGloballyClosed(): boolean {
  const open = process.env.REVEALUI_SIGNUP_OPEN === 'true';
  const whitelisted = Boolean(process.env.REVEALUI_SIGNUP_WHITELIST);
  return !(open || whitelisted);
}

async function signUpHandler(request: NextRequest): Promise<NextResponse> {
  try {
    // White-label / fleet-mode: fail fast before body parse when signup is
    // globally closed (default posture for RevForge kits). Returns a stable
    // 403 with no schema leakage.
    if (isSignupGloballyClosed()) {
      return createApplicationErrorResponse(
        'Signups are currently restricted. Contact the administrator for access.',
        'SIGNUP_RESTRICTED',
        403,
      );
    }

    const rawPlan = request.nextUrl.searchParams.get('plan');
    const plan: 'pro' | 'max' | 'enterprise' | null =
      rawPlan === 'pro' || rawPlan === 'max' || rawPlan === 'enterprise' ? rawPlan : null;
    const license = parseBuyablePerpetualLicenseSku(request.nextUrl.searchParams.get('license'));
    const interval = parseBillingInterval(request.nextUrl.searchParams.get('interval'));

    let body: unknown;
    try {
      body = await request.json();
    } catch (jsonError) {
      return createValidationErrorResponse('Invalid JSON in request body', 'body', null, {
        parseError: jsonError instanceof Error ? jsonError.message : 'Malformed JSON',
      });
    }

    // Validate request body using contract
    const validationResult = SignUpRequestContract.validate(body);

    if (!validationResult.success) {
      // Extract first validation error for user-friendly response
      const firstIssue = validationResult.errors.issues[0];
      return createValidationErrorResponse(
        firstIssue?.message || 'Validation failed',
        firstIssue?.path?.join('.') || 'body',
        body,
        {
          issues: validationResult.errors.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      );
    }

    // Contract automatically sanitizes email (lowercase, trim) and name (trim, normalize spaces)
    const { email: sanitizedEmail, password, name: sanitizedName } = validationResult.data;
    const { tosAcceptedAt, tosVersion } = getTosAcceptance();

    // Check signup whitelist before proceeding
    if (!isSignupAllowed(sanitizedEmail)) {
      return createApplicationErrorResponse(
        'Signups are currently restricted. Contact the administrator for access.',
        'SIGNUP_RESTRICTED',
        403,
      );
    }

    // The deployment-license user cap is a self-hosted (Forge) concept and must
    // NOT gate hosted onboarding (it would cap the whole control plane at the
    // free seat count). Mode: REVEALUI_DEPLOYMENT_MODE (GAP-260 P4-1), fallback
    // private-key presence — hosted multi-tenant uses per-account admission.
    const { detectDeploymentMode } = await import('@revealui/core/deployment-mode');
    const isSelfHostedForge = detectDeploymentMode(process.env) === 'forge';
    // Track whether this is the first user  -  they get admin role automatically.
    let isFirstUser = false;
    try {
      await initializeLicense();
      const maxUsers = getMaxUsers();
      const db = getClient();
      if (maxUsers !== Infinity && isSelfHostedForge) {
        // Check user limit. Prefer advisory lock inside a transaction to serialize
        // concurrent sign-up limit checks (prevents TOCTOU race). Falls back to a
        // non-atomic count when the driver doesn't support transactions (e.g. Neon HTTP).
        let limitExceeded = false;
        let limitMsg = '';
        try {
          await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(42000001)`);
            const [row] = await tx
              .select({ total: count() })
              .from(users)
              .where(eq(users.status, 'active'));
            const activeCount = row?.total ?? 0;
            isFirstUser = activeCount === 0;
            if (activeCount >= maxUsers) {
              limitExceeded = true;
              limitMsg = `User limit reached (${activeCount}/${maxUsers}). Upgrade your license to add more users.`;
            }
          });
        } catch (txError) {
          // Neon HTTP driver doesn't support transactions  -  fall back to simple count.
          // Safe for single-instance admin; concurrent sign-ups have a small TOCTOU window.
          logger.warn('Transaction not supported, falling back to non-atomic user count', {
            error: txError instanceof Error ? txError.message : String(txError),
          });
          const activeCount = await countActiveUsers(db);
          isFirstUser = activeCount === 0;
          if (activeCount >= maxUsers) {
            limitExceeded = true;
            limitMsg = `User limit reached (${activeCount}/${maxUsers}). Upgrade your license to add more users.`;
          }
        }
        if (limitExceeded) {
          return createApplicationErrorResponse(limitMsg, 'USER_LIMIT_REACHED', 403);
        }
      } else {
        // No per-tier limit  -  still need to know if this is the first user
        const activeCount = await countActiveUsers(db);
        isFirstUser = activeCount === 0;
      }
    } catch (limitError) {
      logger.error('User limit check failed during sign-up', {
        error: limitError instanceof Error ? limitError.message : String(limitError),
      });
      return createApplicationErrorResponse(
        'Unable to verify account limits. Please try again.',
        'LIMIT_CHECK_FAILED',
        503,
      );
    }

    // Get user agent and IP address for session tracking
    const userAgent = request.headers.get('user-agent') || undefined;
    const ipAddress =
      request.headers.get('x-real-ip') ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      undefined;

    // GAP-256 PR-3b: admit **before** any users insert (K13). Shadow → always admit.
    const admit = await admitFreeIntake({
      channel: 'free_signup',
      email: sanitizedEmail,
      payingIntent: { kind: 'none' },
    });
    if (admit.decision === 'waitlist') {
      return NextResponse.json(
        {
          success: false,
          error: 'WAITLISTED',
          code: 'WAITLISTED',
          waitlistToken: admit.waitlistToken,
          positionEstimate: admit.positionEstimate ?? null,
          message: 'Free signup is temporarily waitlisted. Paid signup remains available.',
          paidSignupPath: '/api/admission/paid-signup',
        },
        { status: 202 },
      );
    }

    const result = await signUp(sanitizedEmail, password, sanitizedName, {
      userAgent,
      ipAddress,
      tosAcceptedAt,
      tosVersion,
    });

    if (!result.success) {
      return createApplicationErrorResponse(
        result.error || 'Unable to create account',
        'SIGNUP_FAILED',
        400,
      );
    }

    // Free entitlement@t0 (K15) — best-effort
    if (result.user?.id) {
      try {
        await ensureFreeSignupEntitlement({
          userId: result.user.id,
          cohortLimits: admit.cohortLimits,
          displayName: sanitizedName,
        });
      } catch (entErr) {
        logger.error('Failed free entitlement@t0 after admin sign-up (non-fatal)', {
          userId: result.user.id,
          error: entErr instanceof Error ? entErr.message : String(entErr),
        });
      }
    }

    // First user becomes owner (DB) + super-admin (_json.roles) with verified
    // email so they can access /admin immediately. GAP-244: same role as CLI
    // bootstrap / setup (owner), not tenant 'admin'.
    let resolvedUser = result.user;
    if (isFirstUser && result.user?.id) {
      try {
        const db = getClient();
        const updatedUser = await updateUser(db, result.user.id, {
          role: 'owner',
          emailVerified: true,
          emailVerifiedAt: new Date(),
        });
        // Grant the app-layer super-admin role in `_json.roles`. The DB `role`
        // column above is read by the proxy/cookie gate, but the engine's
        // access gates (isSuperAdmin / isAdmin via hasRole) read `_json.roles`
        // — without this the first user is an owner the engine still denies.
        // signUp() creates users via a typed insert that never populates
        // `_json`, so the grant must be a typed update afterward. Canonical
        // owner shape per #1219 / GAP-244: DB role owner + _json.roles=['super-admin'].
        await grantSuperAdminRoleById(db, result.user.id);
        try {
          await ensurePlatformOperatorEntitlement({ userId: result.user.id });
        } catch (entErr) {
          logger.error('Failed enterprise grant after first-user promotion (non-fatal)', {
            userId: result.user.id,
            error: entErr instanceof Error ? entErr.message : String(entErr),
          });
        }
        if (updatedUser) {
          resolvedUser = {
            ...updatedUser,
            emailVerificationToken: result.user.emailVerificationToken,
          };
        }
      } catch (upgradeError) {
        // Non-fatal  -  user was created, but couldn't be promoted (DB `role`
        // and/or the `_json.roles` super-admin grant). Loud: a half-promoted
        // first user can't reach the engine-gated admin surface and needs a
        // manual backfill.
        logger.error('Failed to promote first user to owner/super-admin', {
          userId: result.user.id,
          error: upgradeError instanceof Error ? upgradeError.message : String(upgradeError),
        });
      }
    }

    // Await Workspace Gmail so "check your inbox" is not shown before
    // Gmail API has accepted the message. Fire-and-forget raced the UI
    // and dropped sends on serverless freeze.
    if (!isFirstUser && resolvedUser?.email && resolvedUser?.emailVerificationToken) {
      const emailResult = await sendVerificationEmail(
        resolvedUser.email,
        resolvedUser.emailVerificationToken,
        license ? undefined : (plan ?? undefined),
        license ?? undefined,
        request.nextUrl.origin,
        license ? null : interval,
      );
      if (!emailResult.success) {
        logger.error('Failed to send verification email', {
          userId: resolvedUser.id,
          error: emailResult.error,
        });
      }
    }

    // Create response with user data
    const response = NextResponse.json({
      user: {
        id: resolvedUser?.id,
        email: resolvedUser?.email,
        name: resolvedUser?.name,
        avatarUrl: resolvedUser?.avatarUrl,
        role: resolvedUser?.role,
        emailVerified: resolvedUser?.emailVerified ?? false,
      },
    });

    // Grant session if email is verified. First-user owner accounts are verified
    // immediately above. Other new signups must verify their email first.
    const isVerified = resolvedUser?.emailVerified ?? false;

    if (result.sessionToken && isVerified) {
      // Set role cookie for proxy.ts role-aware gate (defense-in-depth).
      const userRole = resolvedUser?.role ?? 'viewer';
      const requestHost = requestHostFromHeaders((name) => request.headers.get(name));
      response.cookies.set('revealui-role', userRole, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 7,
        domain: sessionCookieDomain({ requestHost }),
      });

      response.cookies.set('revealui-session', result.sessionToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24, // 1 day (matches DB session expiry)
        domain: sessionCookieDomain({ logIfMissing: true, requestHost }),
      });
    }

    return response;
  } catch (error) {
    logger.error('Error signing up', { error });
    return createErrorResponse(error, {
      endpoint: '/api/auth/sign-up',
      operation: 'sign_up',
    });
  }
}

// Export rate-limited handler
export const POST = withRateLimit(signUpHandler, {
  maxAttempts: 5,
  windowMs: 15 * 60 * 1000, // 15 minutes
  keyPrefix: 'signup',
  failClosed: true,
});
