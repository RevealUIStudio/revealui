'use client';

import type { FeatureFlags } from '@revealui/core/features';
import type React from 'react';
import { isLicensedFeatureUnlocked } from '@/lib/access/license-honesty';
import { useLicense } from '@/lib/providers/LicenseProvider';
import { UpgradePrompt } from '../../components/UpgradePrompt';

interface LicenseGateProps {
  /** Feature flag that must be enabled to show children */
  feature: keyof FeatureFlags;
  children: React.ReactNode;
  /** 'inline' shows UpgradePrompt below; 'dialog' blurs children with upgrade overlay */
  mode?: 'inline' | 'dialog';
  /**
   * When true and the deployment is self-hosted Forge (`REVEALUI_DEPLOYMENT_MODE=forge`),
   * allow Free installs to access shipped built-in agent surfaces gated on `feature="ai"`.
   */
  allowFreeBuiltinAgents?: boolean;
}

/**
 * Client-side license gate. Renders children when the feature is enabled,
 * otherwise shows an UpgradePrompt. Shows a spinner while the license is loading.
 *
 * `mode='dialog'`: renders children behind a blurred overlay with the upgrade
 * prompt on top  -  lets users preview the locked feature.
 *
 * Note: this is a UX layer only  -  API-level enforcement happens in the API middleware.
 */
export function LicenseGate({
  feature,
  children,
  mode = 'inline',
  allowFreeBuiltinAgents = false,
}: LicenseGateProps) {
  const {
    features,
    isLoading,
    tier,
    isFleetOperator,
    allowFreeBuiltinAgents: forgeBuiltinsAllowed,
  } = useLicense();

  if (isLoading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <div
          className="h-5 w-5 animate-spin rounded-full border-2 border-foreground/10 border-t-foreground"
          aria-hidden="true"
        />
      </div>
    );
  }

  const enabled =
    isLicensedFeatureUnlocked({
      feature,
      features,
      tier,
      isFleetOperator,
    }) ||
    (feature === 'ai' && allowFreeBuiltinAgents && forgeBuiltinsAllowed);

  if (!enabled) {
    if (mode === 'dialog') {
      return (
        <div className="relative">
          <div className="pointer-events-none select-none blur-sm" aria-hidden="true">
            {children}
          </div>
          <div className="absolute inset-0 flex items-start justify-center pt-12 bg-background/60">
            <div className="max-w-lg w-full">
              <UpgradePrompt feature={feature} />
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="p-6">
        <UpgradePrompt feature={feature} />
      </div>
    );
  }

  return <>{children}</>;
}
