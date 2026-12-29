/**
 * License Enforcement Middleware for Hono API
 *
 * Gates routes by license tier or feature flag.
 * Uses the cached license state from @revealui/core  -  no DB call per request.
 */

import { getConfiguredStripeMode } from '@revealui/config/stripe-mode';
import {
  detectDeploymentMode,
  isBuiltinAgentId,
  isFreeSelfHostedBuiltinAgentsAllowed,
} from '@revealui/core/deployment-mode';
import {
  type FeatureFlags,
  getFeaturesForTier,
  getRequiredTier,
  isFeatureEnabled,
} from '@revealui/core/features';
import {
  getCurrentTier,
  getGraceConfig,
  getLicensePayload,
  getLicenseStatus,
  hostMatchesLicensedDomains,
  type LicensePayload,
  type LicenseTier,
} from '@revealui/core/license';
import { logger } from '@revealui/core/observability/logger';
import { trackX402PaymentRequired } from '@revealui/core/observability/metrics';
import { ALLOW_UNLICENSED_SELF_HOST_ENV } from '@revealui/core/revforge-license-boot';
import type { MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import {
  recordMilestoneMeterFirstSafe,
  UPGRADE_INTENT_METER_NAME,
} from '../lib/nudges/milestone-meters.js';
import {
  buildPaymentRequired,
  encodePaymentRequired,
  getAdvertisedCurrencyLabel,
  getX402Config,
  verifyPayment,
} from './x402.js';

/** Configurable URLs and contact info for license error messages */
const PRICING_URL = process.env.REVEALUI_PRICING_URL ?? 'https://revealui.com/pricing';
const SUPPORT_EMAIL = process.env.REVEALUI_SUPPORT_EMAIL ?? 'support@revealui.com';

/** DB evidence is scoped to the signed grant, never shared across a customer's tokens. */
const dbStatusCache = new Map<
  string,
  { status: string; checkedAt: number; unreachableSince: number | null }
>();

/**
 * TTL for the DB status cache. Defaults to 30s (was 5 min until GAP-139).
 *
 * Rationale: this cache sits on both the hosted path and the legacy
 * self-hosted JWT path. On the legacy path, a cancelled / refunded /
 * revoked customer continues to receive Pro feature access until the TTL
 * expires. A 5-minute window is too long for STRIPE_LIVE_MODE — for a
 * paying customer this is a billing-incorrect window; for a fraudulent /
 * abuse case it's a 5-minute escape hatch.
 *
 * 30s balances revocation propagation speed against per-request DB read
 * pressure on the hosted path. Operators can override via
 * `DB_STATUS_CHECK_INTERVAL_MS` env (e.g. `=0` to disable the cache for
 * incident debugging).
 *
 * The maximum is capped at 60_000ms (60s) so that a misconfigured value
 * cannot reintroduce the 5-min regression. Values >60_000 are clamped
 * with a warning.
 *
 * Mirrors the env-override pattern in `@revealui/core/license`'s
 * LICENSE_CACHE_TTL_MS (which is a separate, JWT-license cache; this one
 * is the DB-side status cache).
 *
 * See GAP-139.
 */
const DEFAULT_DB_STATUS_CHECK_INTERVAL_MS = 30 * 1000; // 30 seconds
const MAX_DB_STATUS_CHECK_INTERVAL_MS = 60 * 1000; // 60 seconds (hard cap)

function parseDbStatusCheckIntervalEnv(raw: string | undefined): number {
  if (!raw || raw.trim() === '') return DEFAULT_DB_STATUS_CHECK_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DB_STATUS_CHECK_INTERVAL_MS;
  if (parsed > MAX_DB_STATUS_CHECK_INTERVAL_MS) {
    process.stderr.write(
      `DB_STATUS_CHECK_INTERVAL_MS=${parsed} exceeds the ${MAX_DB_STATUS_CHECK_INTERVAL_MS}ms cap; using ${MAX_DB_STATUS_CHECK_INTERVAL_MS}. Longer TTLs extend the post-revocation Pro-access window and are not permitted.\n`,
    );
    return MAX_DB_STATUS_CHECK_INTERVAL_MS;
  }
  return parsed;
}

const DB_STATUS_CHECK_INTERVAL = parseDbStatusCheckIntervalEnv(
  process.env.DB_STATUS_CHECK_INTERVAL_MS,
);

function licenseIdentityKey(payload: LicensePayload): string {
  return JSON.stringify([
    getConfiguredStripeMode(),
    payload.customerId,
    payload.jti,
    payload.tier,
    payload.perpetual === true,
  ]);
}

function isRegisteredRuntimeStatusUsable(status: string, payload: LicensePayload): boolean {
  return status === 'active' || (status === 'support_expired' && payload.perpetual === true);
}

type RequestEntitlements = {
  accountId?: string | null;
  subscriptionStatus?: string | null;
  graceUntil?: Date | null;
  tier?: LicenseTier;
  features?: Partial<Record<keyof FeatureFlags, boolean>>;
};

type FeatureGateMode = 'hybrid' | 'entitlements';
type FeatureGateOptions = {
  mode?: FeatureGateMode;
  /**
   * When true on `feature === 'ai'`, allow Free self-hosted Forge installs
   * (`REVEALUI_DEPLOYMENT_MODE=forge`) to access shipped built-in agent routes.
   */
  allowFreeSelfHostedBuiltins?: boolean;
  /**
   * Optional route param name holding an A2A agent ID. When set alongside
   * `allowFreeSelfHostedBuiltins`, Free Forge is allowed only for shipped
   * built-in agent IDs; custom agent IDs still require Pro.
   */
  builtinAgentIdParam?: string;
};

function getRequestEntitlements(c: { get: (key: string) => unknown }): RequestEntitlements | null {
  return (c.get('entitlements') as RequestEntitlements | undefined) ?? null;
}

/**
 * Require a specific feature to be enabled.
 *
 * When x402 is enabled: returns 402 with x402 payment headers.
 * When x402 is disabled: returns 403 with feature name and required tier.
 */
export const requireFeature = (
  feature: keyof FeatureFlags,
  options: FeatureGateOptions = {},
): MiddlewareHandler => {
  return async (c, next) => {
    const mode = options.mode ?? 'hybrid';
    const requestEntitlements = getRequestEntitlements(c);
    const currentTier =
      requestEntitlements?.tier ?? (mode === 'entitlements' ? 'free' : getCurrentTier());
    const enabledFromRequest = requestEntitlements?.features?.[feature];
    const baseEnabled =
      mode === 'entitlements'
        ? (enabledFromRequest ?? false)
        : (enabledFromRequest ?? isFeatureEnabled(feature));
    const freeForgeBuiltinAllowed =
      feature === 'ai' &&
      options.allowFreeSelfHostedBuiltins === true &&
      isFreeSelfHostedBuiltinAgentsAllowed() &&
      (!options.builtinAgentIdParam || isBuiltinAgentId(c.req.param(options.builtinAgentIdParam)));
    const enabled = baseEnabled || freeForgeBuiltinAllowed;

    if (!enabled) {
      const requiredTier = getRequiredTier(feature);
      const x402 = getX402Config();

      // GAP-300 free-pro-gate: free-tier callers who knowingly hit a paid gate.
      // First-ever usage_meters row only (idempotent). Never blocks the denial.
      // Does not change which requests are allowed/denied.
      if (currentTier === 'free') {
        const accountId =
          requestEntitlements?.accountId ??
          (c.get('entitlements') as { accountId?: string | null } | undefined)?.accountId;
        recordMilestoneMeterFirstSafe(accountId, UPGRADE_INTENT_METER_NAME, {
          feature,
          path: new URL(c.req.url).pathname,
        });
      }

      if (x402.enabled) {
        // Check if agent already paid via x402
        const paymentHeader = c.req.header('x-payment-payload');
        if (paymentHeader) {
          const resource = new URL(c.req.url).pathname;
          const result = await verifyPayment(paymentHeader, resource, 'license-feature');
          if (result.valid) {
            await next();
            return;
          }
        }

        const resource = new URL(c.req.url).pathname;
        const paymentRequired = buildPaymentRequired(resource);
        trackX402PaymentRequired('license-feature', getAdvertisedCurrencyLabel());

        return c.json(
          {
            success: false as const,
            error: `Feature '${feature}' requires a ${requiredTier} license. Current tier: ${currentTier}.`,
            code: 'HTTP_402',
            upgrade_url: PRICING_URL,
          },
          402,
          {
            'X-PAYMENT-REQUIRED': encodePaymentRequired(paymentRequired),
            'X-REVEALUI-FEATURE': feature,
          },
        );
      }

      return c.json(
        {
          success: false as const,
          error: `Feature '${feature}' requires a ${requiredTier} license. Current tier: ${currentTier}. Upgrade at ${PRICING_URL}`,
          code: 'HTTP_403',
        },
        403,
      );
    }
    return next();
  };
};

/**
 * Reject any request whose Host is not covered by the license's `domains`
 * claim. Empty `domains` fail closed on Forge production unless
 * `REVEALUI_ALLOW_UNLICENSED_SELF_HOST`. Loopback (localhost / 127.0.0.1) is
 * allowed only when `NODE_ENV` is not production. Subdomain matching lives in
 * `hostMatchesLicensedDomains`.
 *
 * The allowed domains come from the verified JWT payload (`getLicensePayload`),
 * so the lock is cryptographically bound — it cannot be spoofed via an env var.
 * This is the single request-time domain-lock for RevForge/Fleet; it replaced
 * the env-var-driven `domainLockMiddleware` (deleted) and the duplicated inline
 * check in `apps/admin/src/proxy.ts`.
 */
export const requireDomain = (): MiddlewareHandler => {
  return async (c, next) => {
    const payload = getLicensePayload();
    const isProduction = process.env.NODE_ENV === 'production';
    const isForge = detectDeploymentMode(process.env) === 'forge';
    const allowUnlicensed = process.env[ALLOW_UNLICENSED_SELF_HOST_ENV] === 'true';

    if (!payload) {
      await next();
      return;
    }

    const domains = payload.domains ?? [];
    if (domains.length === 0) {
      if (isForge && isProduction && !allowUnlicensed) {
        throw new HTTPException(403, {
          message:
            'This RevealUI instance has no licensed domains claim. Set REVEALUI_ALLOW_UNLICENSED_SELF_HOST=true for Free (OSS), or install a license with domains.',
        });
      }
      await next();
      return;
    }

    // Published APIs (NODE_ENV=production) must not accept Host: localhost
    // when a domains claim is present. Trial / unpublished still may.
    const host = c.req.header('host') ?? '';
    if (!hostMatchesLicensedDomains(host, domains, { allowLoopback: !isProduction })) {
      throw new HTTPException(403, {
        message: `This RevealUI instance is not licensed for host '${host || '(none)'}'. Licensed domains: ${domains.join(', ')}`,
      });
    }

    await next();
  };
};

/**
 * Check license status in the database with a bounded 30-second default cache.
 * Returns 403 if the license has been revoked or expired.
 * Skips check for free tier (no license to validate).
 * Authority outages retain a previously checked status for the configured
 * grace window. Without that evidence, or after grace, requests fail closed.
 * Cache evidence is process-local; a restart requires a successful check.
 *
 * @param queryLicenseStatus - Queries the DB for this exact signature-verified grant.
 *   Injected to avoid coupling middleware to DB schema imports.
 */
export const checkLicenseStatus = (
  queryLicenseStatus: (payload: LicensePayload) => Promise<string | null>,
): MiddlewareHandler => {
  return async (c, next) => {
    const requestEntitlements = getRequestEntitlements(c);
    if (requestEntitlements?.accountId) {
      const status = requestEntitlements.subscriptionStatus;
      if (status === 'revoked') {
        throw new HTTPException(403, {
          message: `Your subscription has been revoked. Contact ${SUPPORT_EMAIL}`,
        });
      }

      if (status === 'expired') {
        throw new HTTPException(403, {
          message: `Your subscription has expired. Renew at ${PRICING_URL}`,
        });
      }

      // Enforce past_due at request time, not solely via the sweep-grace-periods
      // cron: once graceUntil has elapsed, deny regardless of whether the cron has
      // flipped the row to 'expired' yet. This mirrors the cron's exact transition
      // (status 'past_due' AND graceUntil <= now) so a paused/undeployed/mis-secreted
      // cron cannot leave a delinquent account on Pro indefinitely. A past_due row
      // with a null or future graceUntil is left to the grace window / the
      // entitlement-tier downgrade in entitlementMiddleware.
      if (status === 'past_due') {
        const graceUntil = requestEntitlements.graceUntil;
        const graceElapsed = graceUntil != null && graceUntil.getTime() <= Date.now();
        if (graceElapsed) {
          throw new HTTPException(403, {
            message: `Your subscription is past due and the grace period has ended. Renew at ${PRICING_URL}`,
          });
        }
      }

      await next();
      return;
    }

    const payload = getLicensePayload();

    // No license  -  free tier, no DB check needed
    if (!payload) {
      await next();
      return;
    }

    if (!payload.jti?.trim() || payload.jti !== payload.jti.trim()) {
      throw new HTTPException(403, { message: 'Your license has no valid registered identity.' });
    }

    const now = Date.now();
    const identityKey = licenseIdentityKey(payload);
    const cached = dbStatusCache.get(identityKey);
    if (!cached || now - cached.checkedAt > DB_STATUS_CHECK_INTERVAL) {
      try {
        const status = await queryLicenseStatus(payload);
        dbStatusCache.set(identityKey, {
          status: status ?? 'unregistered',
          checkedAt: now,
          unreachableSince: null,
        });
      } catch {
        if (!cached) {
          throw new HTTPException(503, {
            message: 'License status is unavailable and no previously validated status is cached.',
          });
        }

        // Known denials remain denials throughout an outage, including after
        // grace expires. Never delete the last authoritative status here.
        if (isRegisteredRuntimeStatusUsable(cached.status, payload)) {
          cached.unreachableSince ??= now;
          const infraGraceMs = getGraceConfig().infraDays * 86_400_000;
          const unreachableDuration = now - cached.unreachableSince;
          if (unreachableDuration >= infraGraceMs) {
            throw new HTTPException(503, {
              message:
                'License status is unavailable and the infrastructure grace period has ended.',
            });
          }

          const graceRemainingMs = infraGraceMs - unreachableDuration;
          c.header('X-License-Mode', 'grace');
          c.header('X-License-Grace-Remaining', String(Math.ceil(graceRemainingMs / 86_400_000)));
        }
      }
    }

    const effective = dbStatusCache.get(identityKey);

    // Revoked — immediate fail-closed, no grace period
    if (effective?.status === 'revoked') {
      throw new HTTPException(403, {
        message: `Your license has been revoked. Contact ${SUPPORT_EMAIL}`,
      });
    }

    if (effective?.status === 'expired') {
      throw new HTTPException(403, {
        message: `Your license has expired. Renew at ${PRICING_URL}`,
      });
    }

    if (!(effective && isRegisteredRuntimeStatusUsable(effective.status, payload))) {
      throw new HTTPException(403, {
        message: `Your license has no usable registered entitlement. Contact ${SUPPORT_EMAIL}`,
      });
    }

    // Surface license status in response headers for client-side banners
    const status = getLicenseStatus();
    if (status.mode === 'grace') {
      c.header('X-License-Mode', 'grace');
      if (status.graceRemainingMs) {
        c.header(
          'X-License-Grace-Remaining',
          String(Math.ceil(status.graceRemainingMs / 86_400_000)),
        );
      }
    }

    await next();
  };
};

/**
 * Local AI (Ollama / Inference Snaps / aiLocal) is a Free feature (WHAT_IS).
 * Stored entitlement blobs may omit the key; fall back to the tier map.
 * An explicit `aiLocal: false` (paid-pending) stays denied.
 */
function isLocalAiEntitled(
  requestEntitlements: RequestEntitlements | null,
  currentTier: LicenseTier,
  mode: FeatureGateMode,
): boolean {
  const stored = requestEntitlements?.features?.aiLocal;
  if (stored === true) return true;
  if (stored === false) return false;

  if (requestEntitlements) {
    return getFeaturesForTier(currentTier).aiLocal;
  }

  if (mode !== 'entitlements') {
    return isFeatureEnabled('aiLocal');
  }

  return false;
}

/**
 * Require AI access  -  local inference (Ollama/Snaps) on free tier, full harness on Pro+.
 *
 * `aiLocal` is entitled on Free (dashboard chat + Ollama). Server env
 * (`OLLAMA_BASE_URL` / `INFERENCE_SNAPS_BASE_URL`) remains a self-host
 * fallback. Cloud-hosted open models via the RevealUI harness stay Pro+.
 * Downstream handlers enforce local-only when `aiAccessMode === 'local'`
 * (see agent-stream.ts).
 */
export const requireAIAccess = (options: FeatureGateOptions = {}): MiddlewareHandler => {
  return async (c, next) => {
    const mode = options.mode ?? 'hybrid';
    const requestEntitlements = getRequestEntitlements(c);
    const currentTier =
      requestEntitlements?.tier ?? (mode === 'entitlements' ? 'free' : getCurrentTier());

    // Pro+ users always have full AI access
    const aiEnabled =
      mode === 'entitlements'
        ? (requestEntitlements?.features?.ai ?? false)
        : (requestEntitlements?.features?.ai ?? isFeatureEnabled('ai'));

    if (aiEnabled) {
      await next();
      return;
    }

    if (isFreeSelfHostedBuiltinAgentsAllowed()) {
      await next();
      return;
    }

    const hasLocalInference =
      !!process.env.OLLAMA_BASE_URL || !!process.env.INFERENCE_SNAPS_BASE_URL;
    if (isLocalAiEntitled(requestEntitlements, currentTier, mode) || hasLocalInference) {
      // Tag the request so downstream handlers know this is local-only access
      c.set('aiAccessMode', 'local');
      await next();
      return;
    }

    // No local inference, no Pro license  -  block
    const requiredTier = getRequiredTier('ai');
    const x402 = getX402Config();

    if (x402.enabled) {
      const paymentHeader = c.req.header('x-payment-payload');
      if (paymentHeader) {
        const resource = new URL(c.req.url).pathname;
        const result = await verifyPayment(paymentHeader, resource, 'license-ai');
        if (result.valid) {
          await next();
          return;
        }
      }

      const resource = new URL(c.req.url).pathname;
      const paymentRequired = buildPaymentRequired(resource);
      trackX402PaymentRequired('license-ai', getAdvertisedCurrencyLabel());

      return c.json(
        {
          success: false as const,
          error: `AI requires a ${requiredTier} license or local inference (OLLAMA_BASE_URL or INFERENCE_SNAPS_BASE_URL). Current tier: ${currentTier}.`,
          code: 'HTTP_402',
          upgrade_url: PRICING_URL,
        },
        402,
        {
          'X-PAYMENT-REQUIRED': encodePaymentRequired(paymentRequired),
          'X-REVEALUI-FEATURE': 'ai',
        },
      );
    }

    return c.json(
      {
        success: false as const,
        error: `AI requires a ${requiredTier} license or local inference (set OLLAMA_BASE_URL or INFERENCE_SNAPS_BASE_URL). Current tier: ${currentTier}. Upgrade at ${PRICING_URL}`,
        code: 'HTTP_403',
      },
      403,
    );
  };
};

/** Advisory support coverage for exactly the signed perpetual grant. */
const supportExpiryCache = new Map<
  string,
  { supportExpiresAt: Date | null; perpetual: boolean; checkedAt: number }
>();

/**
 * Report the support/update coverage period for a perpetual license.
 * Purchased runtime entitlements continue after coverage ends. Revocation is
 * enforced separately by checkLicenseStatus; support metadata never changes
 * the request's tier, features, or permission to write.
 */
export const checkSupportExpiry = (
  querySupportExpiry: (
    payload: LicensePayload,
  ) => Promise<{ supportExpiresAt: Date | null; perpetual: boolean }>,
): MiddlewareHandler => {
  return async (c, next) => {
    const payload = getLicensePayload();

    // Only applies to perpetual licenses identified by the JWT
    if (!payload?.perpetual) {
      await next();
      return;
    }

    const now = Date.now();
    const identityKey = licenseIdentityKey(payload);
    const cached = supportExpiryCache.get(identityKey);

    if (!cached || now - cached.checkedAt > DB_STATUS_CHECK_INTERVAL) {
      try {
        const info = await querySupportExpiry(payload);
        supportExpiryCache.set(identityKey, {
          supportExpiresAt: info.supportExpiresAt,
          perpetual: info.perpetual,
          checkedAt: now,
        });
      } catch {
        // This lookup is advisory coverage metadata, not license validation.
        // The preceding license-status guard still enforces revocation.
        c.header('X-Support-Status', 'unavailable');
        logger.warn('Perpetual support coverage lookup unavailable');
        await next();
        return;
      }
    }

    const effective = supportExpiryCache.get(identityKey);

    // Not a perpetual license in the DB (should not happen if JWT has perpetual=true, but be safe)
    if (!effective?.perpetual) {
      await next();
      return;
    }

    // Set the support expiry header so clients can show renewal prompts
    if (effective.supportExpiresAt) {
      c.header('X-Support-Expires', effective.supportExpiresAt.toISOString());
    }

    if (effective.supportExpiresAt && effective.supportExpiresAt.getTime() <= now) {
      c.header('X-Support-Status', 'expired');
    }

    await next();
  };
};

/**
 * Reset the DB status cache. Primarily for testing.
 */
export function resetDbStatusCache(): void {
  dbStatusCache.clear();
}

/**
 * Reset the support expiry cache. Primarily for testing.
 */
export function resetSupportExpiryCache(): void {
  supportExpiryCache.clear();
}
