/**
 * AI Feature Gate Middleware
 *
 * Provides gate functions for AI-related API routes.
 * - `checkAIFeatureGate(userId)` checks the `ai` feature (Pro tier, $49/mo)
 * - `checkAIMemoryFeatureGate(userId)` checks the `aiMemory` feature (Pro tier, $49/mo)
 *
 * Resolution (GAP-477 + GAP-300 honesty):
 * 1. Fail closed if no userId
 * 2. Account entitlements via membership + account_entitlements
 * 3. Platform / fleet-operator identity (`_json.roles` super-admin) — Enterprise
 *    feature map. Sidebar Unlimited must not still Pro-gate API routes.
 * 4. Fallback to process-level isFeatureEnabled (fleet/self-host JWT license)
 * 5. If account lookup cannot run (no DB URL, pool error), fall through to (4)
 *    so fleet kits and unit tests that only mock process license still work
 * 6. Dev bypass only when REVEALUI_ALLOW_DEV_FEATURE_BYPASS=1 (not NODE_ENV)
 */

import { isFreeSelfHostedBuiltinAgentsAllowed } from '@revealui/core/deployment-mode';
import { type FeatureFlags, isFeatureEnabled } from '@revealui/core/features';
import { getClient } from '@revealui/db/client';
import { logger } from '@revealui/utils/logger';
import { NextResponse } from 'next/server';
import { accountHasFeature, platformOperatorHasFeature } from '@/lib/access/account-feature';

function allowDevFeatureBypass(): boolean {
  return process.env.REVEALUI_ALLOW_DEV_FEATURE_BYPASS === '1';
}

async function userHasFeature(
  userId: string | null | undefined,
  featureKey: keyof FeatureFlags,
): Promise<boolean> {
  if (!userId) return false;
  if (allowDevFeatureBypass()) return true;

  try {
    const db = getClient();
    if (await accountHasFeature(db, userId, featureKey)) return true;
    if (await platformOperatorHasFeature(db, userId, featureKey)) return true;
  } catch (error) {
    // No DATABASE_URL in unit tests, or transient DB outage: do not 500 the
    // request. Hosted production still fails closed when process license is free
    // and the account row was never readable as true.
    logger.warn('account feature lookup failed; falling back to process license', {
      featureKey,
      message: error instanceof Error ? error.message : String(error),
    });
  }

  // Fleet / single-tenant self-host: process license JWT
  return isFeatureEnabled(featureKey);
}

/**
 * Returns a 403 NextResponse if AI features are not enabled for this user.
 * Returns null if the request should proceed.
 * Call only after AuthN with session.user.id.
 */
export async function checkAIFeatureGate(
  userId: string | null | undefined,
): Promise<NextResponse | null> {
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (await userHasFeature(userId, 'ai')) return null;
  return NextResponse.json({ error: 'AI features require a Pro license' }, { status: 403 });
}

/**
 * Built-in agent chat gate: allows Pro+ users (`ai` feature) OR Free
 * self-hosted Forge installs (`REVEALUI_DEPLOYMENT_MODE=forge`).
 * Hosted Free users continue to receive 403.
 */
export async function checkBuiltinAgentFeatureGate(
  userId: string | null | undefined,
): Promise<NextResponse | null> {
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (await userHasFeature(userId, 'ai')) return null;
  if (isFreeSelfHostedBuiltinAgentsAllowed()) return null;
  return NextResponse.json({ error: 'AI features require a Pro license' }, { status: 403 });
}

/**
 * Returns a 403 NextResponse if AI Memory features are not enabled for this user.
 * AI Memory routes (episodic, working, context, vector search) require Pro ($49/mo).
 * Call only after AuthN with session.user.id.
 */
export async function checkAIMemoryFeatureGate(
  userId: string | null | undefined,
): Promise<NextResponse | null> {
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (await userHasFeature(userId, 'aiMemory')) return null;
  return NextResponse.json({ error: 'AI Memory features require a Pro license' }, { status: 403 });
}
