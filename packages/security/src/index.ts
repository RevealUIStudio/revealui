/**
 * Security & Compliance — client-safe barrel.
 *
 * The default entry (`.`) re-exports only modules free of `node:` built-ins, so
 * it is safe in any bundle (browser, RSC, server): alerting, authorization,
 * encryption (Web Crypto), GDPR storage, headers, logger, request-IP, and input
 * sanitization.
 *
 * Server-only modules that pull `node:` built-ins — authentication (node:crypto),
 * GDPR managers (node:crypto), audit logging (node:crypto), and SSRF/DNS
 * (node:dns): live behind the explicit `@revealui/security/server` subpath.
 * The signed review-receipt contract is separately exposed through
 * `@revealui/security/review-receipt`; neither Node-only path enters this barrel,
 * so client/RSC bundles stay clear of the `node:` graph (the crash class fixed
 * by #1046). `@revealui/core/security` re-exports this barrel and `./server`.
 * The `./sanitize` subpath remains the minimal client-safe URL/HTML surface.
 *
 * @packageDocumentation
 */

export type {
  AlertHandler,
  AlertingConfig,
  SecurityAlert,
  ThresholdRule,
} from './alerting.js';
// Security alerting
export {
  AuditAlertHandler,
  DEFAULT_THRESHOLDS,
  LogAlertHandler,
  SecurityAlertService,
  WebhookAlertHandler,
} from './alerting.js';
export type {
  AuthorizationContext,
  Permission,
  Policy,
  PolicyCondition,
  Role,
} from './authorization.js';
// Authorization
export {
  AuthorizationSystem,
  authorization,
  CommonRoles,
  canAccessResource,
  checkAttributeAccess,
  createAuthorizationMiddleware,
  PermissionBuilder,
  PermissionCache,
  PolicyBuilder,
  permissionCache,
  RequirePermission,
  RequireRole,
} from './authorization.js';
export type { ComplianceProfile, ComplianceProfileId } from './compliance-profile.js';
export {
  HIPAA_COMPLIANCE_PROFILE,
  HIPAA_IDLE_TIMEOUT_SECONDS,
  isHipaaProfile,
  parseComplianceProfileId,
  resolveComplianceProfile,
  STANDARD_COMPLIANCE_PROFILE,
} from './compliance-profile.js';
// Browser cookie consent (client-safe; was previously trapped behind ./server)
export type {
  CookieConsentConfig,
  CookieConsentRecord,
  CookieConsentSource,
} from './cookie-consent.js';
export {
  ACCEPTED_ALL_CONSENT,
  COOKIE_CONSENT_COOKIE,
  COOKIE_CONSENT_EVENT,
  COOKIE_CONSENT_MAX_AGE_SECONDS,
  COOKIE_CONSENT_STORAGE_KEY,
  COOKIE_CONSENT_VERSION,
  CookieConsentManager,
  cookieConsentManager,
  DENIED_OPTIONAL_CONSENT,
  detectPrivacySignal,
  hasAnalyticsConsent,
  parseCookieConsent,
  serializeCookieConsent,
} from './cookie-consent.js';
export type {
  EncryptedData,
  EncryptionConfig,
} from './encryption.js';
// Encryption (Web Crypto — no node: built-ins)
export {
  DataMasking,
  EncryptionSystem,
  EnvelopeEncryption,
  encryption,
  FieldEncryption,
  KeyRotationManager,
  TokenGenerator,
} from './encryption.js';
export type { BreachStorage, GDPRStorage } from './gdpr-storage.js';
// GDPR storage abstraction
export {
  InMemoryBreachStorage,
  InMemoryGDPRStorage,
  parseDataCategories,
  parseDeletionResult,
} from './gdpr-storage.js';
export type {
  CORSConfig,
  ContentSecurityPolicyConfig,
  CorsPresetOptions,
  HSTSConfig,
  PermissionsPolicyConfig,
  ReferrerPolicyValue,
  SecurityHeadersConfig,
} from './headers.js';
// Security headers
export {
  CORSManager,
  CORSPresets,
  createSecurityMiddleware,
  SecurityHeaders,
  SecurityPresets,
  setRateLimitHeaders,
} from './headers.js';
export type {
  HipaaBaaStatus,
  HipaaSurface,
  HipaaSurfaceId,
  HipaaVendorOption,
} from './hipaa-surfaces.js';
export {
  getHipaaSurface,
  HIPAA_GMAIL_API_VENDOR_ID,
  HIPAA_SURFACES,
  isHipaaVendorAllowed,
  listHipaaBlockedDefaultVendors,
} from './hipaa-surfaces.js';
// RFC 8785 JSON canonicalization (pure — no node: built-ins)
export { canonicalizeJcs } from './jcs.js';
// Logger configuration
export type { SecurityLogger } from './logger.js';
export { configureSecurityLogger } from './logger.js';
// Request IP (trusted-proxy-aware)
export type { ClientIpConfig } from './request-ip.js';
export { configureClientIp, getClientIp, resetClientIpConfig } from './request-ip.js';
// Input sanitization
export {
  escapeShellArg,
  escapeSqlIdentifier,
  isSafeUrl,
  isSensitiveLogKey,
  REDACTED,
  redactLogContext,
  redactLogField,
  redactSecretsInString,
  type SanitizeHtmlOptions,
  type ShellDialect,
  sanitizeHtml,
  sanitizeTerminalLine,
  sanitizeUrl,
  type UrlContext,
} from './sanitize.js';
export type {
  ExternalTrustChannel,
  LowTrustDeniedClass,
  LowTrustLimitsConfig,
  LowTrustMode,
  ResolvedTrust,
  ResolveTrustOptions,
  ReviewScope,
  ReviewScopeKind,
  TrustLayer,
  TrustLayerScopeInput,
  TrustPreset,
  TrustResolveFailure,
  TrustResolveFailureReason,
  TrustResolveResult,
  TrustResolveSuccess,
  TrustSource,
} from './trust-preset.js';
export {
  configureLowTrustLimits,
  DEFAULT_LOW_TRUST_MAX_OUTPUT_BYTES,
  EXTERNAL_TRUST_CHANNEL_SOURCES,
  getLowTrustLimits,
  isExternalTrustChannel,
  LOW_TRUST_DENIED_CLASSES,
  LOW_TRUST_MODES,
  parseLowTrustMode,
  REVIEW_SCOPE_KINDS,
  resetLowTrustLimits,
  resolveTrust,
  TRUST_PRESETS,
  TRUST_SOURCES,
} from './trust-preset.js';
