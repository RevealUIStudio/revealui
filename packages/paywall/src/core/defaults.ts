/**
 * Sensible defaults for common SaaS applications.
 *
 * `createPaywall()` with no arguments uses these defaults.
 * Override any part by passing your own config.
 */

import type { FeatureDefinition, LimitDefinition, PaywallConfig } from './types.js';

/** Standard SaaS tiers. Override with your own if needed. */
export const DEFAULT_TIERS = ['free', 'pro', 'max', 'enterprise'] as const;
export type DefaultTier = (typeof DEFAULT_TIERS)[number];

/** Standard SaaS features with sensible tier assignments. */
export const DEFAULT_FEATURES: Record<string, FeatureDefinition<DefaultTier>> = {
  // --- Free tier (available to everyone) ---
  aiLocal: { tier: 'free', label: 'Local AI Inference' },

  // --- Pro tier ---
  ai: { tier: 'pro', label: 'AI Agents' },
  mcp: { tier: 'pro', label: 'MCP Server Integration' },
  payments: { tier: 'pro', label: 'Payment Processing' },
  analytics: { tier: 'pro', label: 'Analytics' },
  customDomain: { tier: 'pro', label: 'Custom Domain' },
  dashboard: { tier: 'pro', label: 'Monitoring Dashboard' },
  advancedSync: { tier: 'pro', label: 'Real-Time Sync' },
  vaultDesktop: { tier: 'pro', label: 'RevVault Desktop' },
  vaultRotation: { tier: 'pro', label: 'Credential Rotation' },
  aiMemory: { tier: 'pro', label: 'AI Memory System' },
  auditLog: { tier: 'pro', label: 'Audit Logging' },

  // --- Max tier ---
  aiInference: { tier: 'max', label: 'Inference Configuration' },
  devkitProfiles: { tier: 'max', label: 'DevKit Profiles' },

  // --- Enterprise tier ---
  multiTenant: { tier: 'enterprise', label: 'Multi-Tenant' },
  whiteLabel: { tier: 'enterprise', label: 'White Label', planned: true },
  /** GAP-464: OIDC MVP live; SAML + admin UI residual */
  sso: { tier: 'enterprise', label: 'SSO / SAML' },
};

/** Standard resource limits. */
export const DEFAULT_LIMITS: Record<string, LimitDefinition<DefaultTier>> = {
  sites: { free: 3, pro: Infinity, max: Infinity, enterprise: Infinity },
  rootDomains: { free: 1, pro: 1, max: 1, enterprise: Infinity },
  subdomains: { free: 2, pro: Infinity, max: Infinity, enterprise: Infinity },
  pages: { free: 10, pro: Infinity, max: Infinity, enterprise: Infinity },
  teamSeats: { free: Infinity, pro: Infinity, max: Infinity, enterprise: Infinity },
  /** Compatibility alias for teamSeats. */
  users: { free: Infinity, pro: Infinity, max: Infinity, enterprise: Infinity },
  selfHostedAgentTasks: { free: Infinity, pro: Infinity, max: Infinity, enterprise: Infinity },
  /** Hosted metered agent tasks. */
  tasksPerMonth: { free: 0, pro: 10_000, max: 50_000, enterprise: Infinity },
};

/** Default cache TTL: 60 seconds. Fast enough for revocation, slow enough for performance. */
export const DEFAULT_CACHE_TTL_MS = 60_000;

/** The complete default config. */
export const DEFAULT_CONFIG: PaywallConfig<DefaultTier, string> = {
  tiers: DEFAULT_TIERS,
  features: DEFAULT_FEATURES,
  limits: DEFAULT_LIMITS,
  license: {
    cache: { ttlMs: DEFAULT_CACHE_TTL_MS },
  },
};
