/**
 * License validation for RevealUI Pro/Enterprise tiers.
 *
 * Edge-compatible: uses the Web Crypto API (`crypto.subtle`) and `jose`
 * exclusively. Safe to import from any runtime (Node, Edge, browser,
 * Workers). No `node:crypto` or filesystem dependencies.
 *
 * @dependencies
 * - jose - JWT signing/verification (Web Crypto API)
 * - zod - Schema validation for license payloads
 */

// jose is imported lazily inside async functions to avoid Turbopack's
// async module initialization ordering issue (see #399). Top-level
// import of jose triggers an asyncModule wrapper that can race with
// other modules in the auth route bundle during page data collection.
import {
  getPlanLimitsForLicense,
  MAX_EXTRA_ROOT_DOMAINS,
  type PlanLimits,
} from '@revealui/contracts/pricing';
import { z } from 'zod';
import { getExplicitDeploymentMode } from './deployment-mode.js';
import { decryptLicenseKey } from './license-encryption.js';
import { logger } from './observability/logger.js';

async function getJose() {
  return await import('jose');
}

/** JWT issuer and audience for license tokens — prevents cross-environment replay */
const LICENSE_ISSUER = process.env.REVEALUI_LICENSE_ISSUER ?? 'https://revealui.com';
const LICENSE_AUDIENCE = process.env.REVEALUI_LICENSE_AUDIENCE ?? 'revealui-license';

/** Available license tiers */
export type LicenseTier = 'free' | 'pro' | 'max' | 'enterprise';

/**
 * License operating mode — determines how the system behaves when license
 * checks encounter various failure conditions.
 *
 * - active: License is valid and current
 * - grace: License has an issue but is within a grace period (still allowed)
 * - read-only: Reserved compatibility state; support lapse does not block perpetual writes
 * - expired: Grace period exhausted — degraded to free tier
 * - invalid: Signature invalid or tampered — hard fail
 * - missing: No license configured — free tier
 */
export type LicenseMode = 'active' | 'grace' | 'read-only' | 'expired' | 'invalid' | 'missing';

/** Detailed result from license status check */
export interface LicenseCheckResult {
  /** Whether the requested action is allowed */
  allowed: boolean;
  /** Current effective tier */
  tier: LicenseTier;
  /** Operating mode */
  mode: LicenseMode;
  /** Human-readable reason for the current mode */
  reason?: string;
  /** Milliseconds remaining in grace period (undefined if not in grace) */
  graceRemainingMs?: number;
  /** Whether writes should be blocked; perpetual support lapse does not set this flag */
  readOnly: boolean;
}

/** Grace period configuration (in days). Overridable via env for testing. */
export interface GracePeriodConfig {
  /** Days after subscription expiry before degrading to free (default: 3) */
  subscriptionDays: number;
  /** Deprecated compatibility setting; does not limit acquired perpetual runtime access */
  perpetualDays: number;
  /** Days of cached-license grace when infra is unreachable (default: 7) */
  infraDays: number;
}

/**
 * Hard cap on LICENSE_GRACE_* days. Env values above this become jwtVerify
 * clockTolerance and must not keep an expired subscription JWT valid forever.
 * Same spirit as {@link MAX_LICENSE_CACHE_TTL_MS}.
 */
export const MAX_LICENSE_GRACE_DAYS = 30;

/**
 * Parse a LICENSE_GRACE_* env value. Unset / non-numeric / negative → fallback.
 * Values above {@link MAX_LICENSE_GRACE_DAYS} are clamped and warned.
 */
export function parseLicenseGraceDaysEnv(envValue: string | undefined, fallback: number): number {
  if (!envValue) return fallback;
  const parsed = Number.parseInt(envValue, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  if (parsed > MAX_LICENSE_GRACE_DAYS) {
    logger.warn(
      `LICENSE_GRACE_* days=${parsed} exceeds the ${MAX_LICENSE_GRACE_DAYS}-day cap; using ${MAX_LICENSE_GRACE_DAYS}. Larger values extend jwtVerify clockTolerance so expired subscription JWTs stay valid and are not permitted.`,
    );
    return MAX_LICENSE_GRACE_DAYS;
  }
  return parsed;
}

function clampGraceDays(days: number): number {
  if (!Number.isFinite(days) || days < 0) return 0;
  return Math.min(days, MAX_LICENSE_GRACE_DAYS);
}

const DEFAULT_GRACE: GracePeriodConfig = {
  subscriptionDays: parseLicenseGraceDaysEnv(process.env.LICENSE_GRACE_SUBSCRIPTION_DAYS, 3),
  perpetualDays: parseLicenseGraceDaysEnv(process.env.LICENSE_GRACE_PERPETUAL_DAYS, 30),
  infraDays: parseLicenseGraceDaysEnv(process.env.LICENSE_GRACE_INFRA_DAYS, 7),
};

let graceConfig: GracePeriodConfig = { ...DEFAULT_GRACE };

/**
 * Configure grace period durations. Useful for testing.
 * Values are clamped to {@link MAX_LICENSE_GRACE_DAYS}.
 */
export function configureGracePeriods(overrides: Partial<GracePeriodConfig>): void {
  const merged = { ...DEFAULT_GRACE, ...overrides };
  graceConfig = {
    subscriptionDays: clampGraceDays(merged.subscriptionDays),
    perpetualDays: clampGraceDays(merged.perpetualDays),
    infraDays: clampGraceDays(merged.infraDays),
  };
}

/** Decoded license payload schema */
const licensePayloadSchema = z.object({
  /** License tier */
  tier: z.enum(['pro', 'max', 'enterprise']),
  /** Organization or customer ID — must be non-empty; used to bind the token to a specific customer */
  customerId: z.string().min(1),
  /** JWT ID — used for per-token revocation; every issued token must carry one */
  jti: z.string().min(1),
  /** Licensed domain(s) */
  domains: z.array(z.string()).optional(),
  /** Legacy claim. Accepted so already-issued keys keep verifying. */
  maxSites: z.number().int().positive().optional(),
  /** Legacy claim. Team seats are now unlimited on every plan. */
  maxUsers: z.number().int().positive().optional(),
  /** Extra root domains purchased for Owner Edition, Pilot, or Launch. */
  extraRootDomains: z.number().int().nonnegative().max(MAX_EXTRA_ROOT_DOMAINS).optional(),
  /** Studio license path. */
  plan: z.enum(['pilot', 'launch']).optional(),
  /**
   * True for one-time perpetual purchases.
   * When set, the exp claim is omitted from the JWT and isLicensed() skips
   * expiry checks  -  the license is valid as long as it hasn't been revoked.
   */
  perpetual: z.boolean().optional(),
  /** License issued-at timestamp */
  iat: z.number().optional(),
  /** License expiration timestamp  -  absent for perpetual licenses */
  exp: z.number().optional(),
});

export type LicensePayload = z.infer<typeof licensePayloadSchema>;

/** License cache TTL configuration */
export interface LicenseCacheConfig {
  /** Cache TTL in milliseconds (default: 15 seconds) */
  ttlMs: number;
}

const DEFAULT_TTL_MS = 15_000; // 15 seconds  -  revoked licenses lose access quickly

/**
 * Hard cap on cache TTL. Any env override exceeding this is clamped + warned.
 * Revoked licenses must not stay cached longer than this, regardless of
 * operator misconfiguration. 15 minutes balances revocation responsiveness
 * against DB load for high-traffic deployments.
 *
 * Tracked by MASTER_PLAN §CR-8 CR8-P1-05.
 */
export const MAX_LICENSE_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Parse and validate the `LICENSE_CACHE_TTL_MS` env value.
 *
 * Rules:
 * - Unset / non-numeric / non-positive → `DEFAULT_TTL_MS` (15s)
 * - Above `MAX_LICENSE_CACHE_TTL_MS` → clamped to cap, warning emitted
 * - Otherwise → parsed value
 *
 * Exported for unit testing. Production code uses the module-load-time
 * evaluation in `DEFAULT_CACHE_CONFIG` below.
 */
export function parseLicenseCacheTtlEnv(envValue: string | undefined): number {
  if (!envValue) return DEFAULT_TTL_MS;
  const parsed = Number.parseInt(envValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TTL_MS;
  if (parsed > MAX_LICENSE_CACHE_TTL_MS) {
    logger.warn(
      `LICENSE_CACHE_TTL_MS=${parsed} exceeds the ${MAX_LICENSE_CACHE_TTL_MS}ms (15-minute) cap; using ${MAX_LICENSE_CACHE_TTL_MS}. Longer TTLs extend the window where revoked licenses retain access and are not permitted.`,
    );
    return MAX_LICENSE_CACHE_TTL_MS;
  }
  return parsed;
}

const DEFAULT_CACHE_CONFIG: LicenseCacheConfig = {
  ttlMs: parseLicenseCacheTtlEnv(process.env.LICENSE_CACHE_TTL_MS),
};

let cacheConfig: LicenseCacheConfig = { ...DEFAULT_CACHE_CONFIG };
let cachedAt = 0;
let refreshInFlight: Promise<LicenseTier> | null = null;
let refreshEpoch = 0;

/**
 * Configure the license cache TTL.
 * Useful for tests (short TTL) or deployments needing faster revocation detection.
 */
export function configureLicenseCache(overrides: Partial<LicenseCacheConfig>): void {
  cacheConfig = { ...DEFAULT_CACHE_CONFIG, ...overrides };
}

/** Cached license state */
interface LicenseState {
  tier: LicenseTier;
  payload: LicensePayload | null;
  validatedAt: number | null;
  /** True when a license key was configured but failed validation (expired, invalid, etc.) */
  keyPresentButInvalid: boolean;
}

let cachedState: LicenseState = {
  tier: 'free',
  payload: null,
  validatedAt: null,
  keyPresentButInvalid: false,
};

/**
 * Restore real newlines in a PEM stored single-line with literal `\n`
 * (Docker / .env files commonly do this). Fixed-string split/join — no
 * authored regex, per the fleet no-regex rule.
 */
export function normalizePem(raw: string): string {
  return raw.split('\\n').join('\n');
}

/**
 * Read a PEM from `env[name]` (defaults to `process.env`), trim, and normalize
 * escaped newlines. Returns `undefined` when missing or blank after trim.
 * Canonical helper for the former 8+ copy-pasted license/webhook PEM unescapes (GAP-396).
 */
export function readPemEnv(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = normalizePem(raw).trim();
  if (trimmed.length === 0) return undefined;
  return trimmed;
}

/**
 * The ordered public-key candidates used to verify license JWTs.
 *
 * Index 0 is the current key (`REVEALUI_LICENSE_PUBLIC_KEY`); index 1, when
 * present, is the incoming rotation key (`REVEALUI_LICENSE_PUBLIC_KEY_NEXT`).
 * During a zero-downtime key rotation BOTH are configured at once, so a token
 * signed by EITHER key verifies GREEN and no customer is interrupted while
 * re-minted tokens propagate. In production the current key is provisioned
 * from the license server; both read from env here.
 *
 * Exported so the hosted boot canary (`apps/server` validate path) builds the
 * SAME ordered, newline-normalized list the request path uses — a NEXT-signed
 * token must pass the canary during a rotation window exactly as it passes a
 * live request.
 */
export function getPublicKeys(): string[] {
  return getPublicKeySnapshot().map(({ publicKey }) => publicKey);
}

type LicensePublicKeyRole = 'current' | 'next';

type LicensePublicKeyCandidate = {
  role: LicensePublicKeyRole;
  publicKey: string;
};

const LICENSE_TRUST_ISSUER = 'https://revealui.com';
const LICENSE_TRUST_AUDIENCE = 'revealui-license';
const LICENSE_TRUST_MANIFEST_MAX_BYTES = 16 * 1024;
const LICENSE_TRUST_PEM_MAX_BYTES = 2 * 1024;
const LICENSE_TRUST_SPKI_BEGIN = '-----BEGIN PUBLIC KEY-----';
const LICENSE_TRUST_SPKI_END = '-----END PUBLIC KEY-----';

export type LicensePublicKeyTrustManifest = {
  version: 1;
  issuer: typeof LICENSE_TRUST_ISSUER;
  audience: typeof LICENSE_TRUST_AUDIENCE;
  keys: Array<{
    role: LicensePublicKeyRole;
    algorithm: 'EdDSA';
    publicKey: string;
    jwtKid: string;
    keyId: string;
  }>;
  digest: string;
  /** Compatibility field for clients of the original current-key response. */
  publicKey: string;
};

export type LicenseTrustVerification = {
  payload: LicensePayload;
  verifiedKeyId: string;
  trustSetDigest: string;
};

function getPublicKeySnapshot(): LicensePublicKeyCandidate[] {
  const current = readPemEnv('REVEALUI_LICENSE_PUBLIC_KEY');
  const next = readPemEnv('REVEALUI_LICENSE_PUBLIC_KEY_NEXT');
  const candidates: LicensePublicKeyCandidate[] = [];
  if (current) candidates.push({ role: 'current', publicKey: current });
  if (next) candidates.push({ role: 'next', publicKey: next });
  return candidates;
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function decodePublicKeySpki(publicKeyPem: string): Uint8Array {
  if (new TextEncoder().encode(publicKeyPem).byteLength > LICENSE_TRUST_PEM_MAX_BYTES) {
    throw new Error('License public key exceeds the supported size');
  }
  if (
    !(
      publicKeyPem.startsWith(LICENSE_TRUST_SPKI_BEGIN) &&
      publicKeyPem.endsWith(LICENSE_TRUST_SPKI_END)
    )
  ) {
    throw new Error('License trust entries must contain a public SPKI PEM');
  }

  const body = publicKeyPem
    .slice(LICENSE_TRUST_SPKI_BEGIN.length, -LICENSE_TRUST_SPKI_END.length)
    .split('\n')
    .join('')
    .split('\r')
    .join('');
  if (body.length === 0 || body.includes('-')) {
    throw new Error('License public key PEM body is invalid');
  }

  let binary: string;
  try {
    binary = atob(body);
  } catch {
    throw new Error('License public key PEM body is invalid');
  }
  if (btoa(binary) !== body) throw new Error('License public key PEM body is not canonical base64');

  const der = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    der[index] = binary.charCodeAt(index);
  }
  return der;
}

async function describeLicensePublicKey(
  candidate: LicensePublicKeyCandidate,
): Promise<LicensePublicKeyTrustManifest['keys'][number]> {
  const spki = decodePublicKeySpki(candidate.publicKey);
  const spkiBuffer = new ArrayBuffer(spki.byteLength);
  new Uint8Array(spkiBuffer).set(spki);
  const key = await crypto.subtle.importKey('spki', spkiBuffer, { name: 'Ed25519' }, true, [
    'verify',
  ]);
  if (key.algorithm.name !== 'Ed25519') {
    throw new Error('License trust entries must use Ed25519');
  }
  const canonicalSpki = new Uint8Array(await crypto.subtle.exportKey('spki', key));
  if (
    canonicalSpki.length !== spki.length ||
    canonicalSpki.some((byte, index) => byte !== spki[index])
  ) {
    throw new Error('License public key SPKI is not canonical');
  }

  const keyId = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', canonicalSpki)));
  const jwtKid = await computeKeyId(candidate.publicKey);
  return {
    role: candidate.role,
    algorithm: 'EdDSA',
    publicKey: candidate.publicKey,
    jwtKid,
    keyId,
  };
}

/**
 * Build the public, versioned trust manifest from the same ordered key snapshot
 * consumed by license verification. Any malformed configured key makes the
 * endpoint fail closed; a malformed NEXT entry is never silently discarded.
 */
export async function getLicensePublicKeyTrustManifest(): Promise<LicensePublicKeyTrustManifest> {
  if (LICENSE_ISSUER !== LICENSE_TRUST_ISSUER || LICENSE_AUDIENCE !== LICENSE_TRUST_AUDIENCE) {
    throw new Error('License issuer configuration does not match the hosted trust contract');
  }
  const snapshot = getPublicKeySnapshot();
  if (snapshot.length === 0 || snapshot[0]?.role !== 'current' || snapshot.length > 2) {
    throw new Error('License current public key is not configured');
  }

  const keys = await Promise.all(snapshot.map(describeLicensePublicKey));
  const keyIds = new Set<string>();
  const jwtKids = new Set<string>();
  for (const key of keys) {
    if (keyIds.has(key.keyId) || jwtKids.has(key.jwtKid)) {
      throw new Error('License trust set contains duplicate key identities');
    }
    keyIds.add(key.keyId);
    jwtKids.add(key.jwtKid);
  }

  const version = 1 as const;
  const digestInput = JSON.stringify({
    version,
    issuer: LICENSE_TRUST_ISSUER,
    audience: LICENSE_TRUST_AUDIENCE,
    keys: keys.map(({ role, algorithm, keyId }) => ({ role, algorithm, keyId })),
  });
  const digest = toHex(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digestInput))),
  );
  const current = keys[0];
  if (!current) throw new Error('License current public key is not configured');
  const manifest: LicensePublicKeyTrustManifest = {
    version,
    issuer: LICENSE_TRUST_ISSUER,
    audience: LICENSE_TRUST_AUDIENCE,
    keys,
    digest,
    publicKey: current.publicKey,
  };

  if (
    new TextEncoder().encode(JSON.stringify(manifest)).byteLength > LICENSE_TRUST_MANIFEST_MAX_BYTES
  ) {
    throw new Error('License trust manifest exceeds the supported size');
  }
  return manifest;
}

/**
 * Reads the license key from environment.
 * Supports encrypted keys (enc:iv:ciphertext:tag format) via REVEALUI_LICENSE_ENCRYPTION_KEY.
 */
async function getLicenseKey(): Promise<string | null> {
  const raw = process.env.REVEALUI_LICENSE_KEY ?? null;
  if (!raw) return null;
  return decryptLicenseKey(raw);
}

/**
 * Computes a deterministic Key ID (kid) from a public key PEM string.
 * Returns the first 8 characters of the SHA-256 hex digest of the PEM.
 *
 * Async because it uses `crypto.subtle.digest` for full edge compatibility.
 */
export async function computeKeyId(publicKeyPem: string): Promise<string> {
  const encoded = new TextEncoder().encode(publicKeyPem);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  let hex = '';
  // Only the first 4 bytes (8 hex chars) — enough to identify rotated keys.
  for (const b of digest.subarray(0, 4)) {
    hex += b.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Validates a license key JWT and returns the decoded payload.
 * Returns null if the key is invalid, expired, or missing.
 *
 * Multi-key rotation (GAP-259 P0-3): `publicKey` accepts either a single PEM
 * or an ORDERED list of candidate PEMs (current first, then the incoming
 * rotation key). The token is verified against each candidate in turn and is
 * accepted on the FIRST success; it is rejected only when EVERY candidate
 * fails. The JWT `kid` header (a SHA-256 fingerprint via `computeKeyId`) is a
 * perf hint used to try the matching key first — it is NOT authoritative, so a
 * token with no `kid` (or a stale one) still verifies against whichever key
 * actually signed it. This lets a deployment run both keys at once during a
 * zero-downtime rotation. A single string keeps the legacy behavior unchanged.
 *
 * Phase 1 audit B-2: when `expectedCustomerId` is supplied, the JWT's
 * `customerId` claim must match exactly — otherwise the token is rejected
 * even when the signature + iss + aud + exp are all valid. This binds a
 * license to its purchaser. Forge mode uses this against the env-configured
 * `REVEALUI_LICENSED_CUSTOMER_ID`. Hosted mode (where the deployment IS the
 * customer) leaves it undefined.
 *
 * Note: `nbf` and `exp` are enforced automatically by jose.jwtVerify against
 * `currentDate` (defaults to now). `iss` and `aud` are enforced via the
 * options below. Signature is enforced via the public key.
 */
export async function validateLicenseKey(
  licenseKey: string,
  publicKey: string | readonly string[],
  expectedCustomerId?: string,
): Promise<LicensePayload | null> {
  // Accept tokens expired within the subscription grace window so the payload
  // is available for grace-period calculations in isLicensed().
  return verifyAndParseLicenseJwt(
    licenseKey,
    publicKey,
    graceConfig.subscriptionDays * 86_400,
    expectedCustomerId,
  );
}

/**
 * Verify against one already-built trust manifest and identify the exact
 * configured key that accepted the token. The returned digest and key ID let
 * a strict online verifier bind its result to the same set the caller fetched.
 */
export async function validateLicenseKeyAgainstTrustManifest(
  licenseKey: string,
  manifest: LicensePublicKeyTrustManifest,
  expectedCustomerId?: string,
): Promise<LicenseTrustVerification | null> {
  try {
    // Detach from the caller before the first await. Callers may retain and
    // mutate their input object while signature verification is in flight.
    const snapshot = Object.freeze({
      version: manifest.version,
      issuer: manifest.issuer,
      audience: manifest.audience,
      digest: manifest.digest,
      publicKey: manifest.publicKey,
      keys: Array.isArray(manifest.keys)
        ? Object.freeze(manifest.keys.map((key) => Object.freeze({ ...key })))
        : manifest.keys,
    });
    if (
      snapshot.version !== 1 ||
      snapshot.issuer !== LICENSE_TRUST_ISSUER ||
      snapshot.audience !== LICENSE_TRUST_AUDIENCE ||
      !/^[0-9a-f]{64}$/.test(snapshot.digest) ||
      !Array.isArray(snapshot.keys) ||
      snapshot.keys.length === 0 ||
      snapshot.keys.length > 2 ||
      snapshot.keys[0]?.role !== 'current' ||
      snapshot.keys.some((key, index) => key.role !== (index === 0 ? 'current' : 'next'))
    ) {
      return null;
    }

    const described = await Promise.all(
      snapshot.keys.map((key) =>
        describeLicensePublicKey({ role: key.role, publicKey: key.publicKey }),
      ),
    );
    const keyIds = new Set<string>();
    const jwtKids = new Set<string>();
    for (let index = 0; index < described.length; index += 1) {
      const actual = described[index];
      const supplied = snapshot.keys[index];
      if (
        !(actual && supplied) ||
        actual.algorithm !== supplied.algorithm ||
        actual.keyId !== supplied.keyId ||
        actual.jwtKid !== supplied.jwtKid ||
        keyIds.has(actual.keyId) ||
        jwtKids.has(actual.jwtKid)
      ) {
        return null;
      }
      keyIds.add(actual.keyId);
      jwtKids.add(actual.jwtKid);
    }
    const digestInput = JSON.stringify({
      version: snapshot.version,
      issuer: snapshot.issuer,
      audience: snapshot.audience,
      keys: described.map(({ role, algorithm, keyId }) => ({ role, algorithm, keyId })),
    });
    const expectedDigest = toHex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digestInput))),
    );
    if (snapshot.digest !== expectedDigest || snapshot.publicKey !== described[0]?.publicKey) {
      return null;
    }

    for (const key of described) {
      const payload = await validateLicenseKey(licenseKey, key.publicKey, expectedCustomerId);
      if (payload) {
        return {
          payload,
          verifiedKeyId: key.keyId,
          trustSetDigest: snapshot.digest,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * How far past `exp` a license JWT is still accepted by the refresh endpoint
 * (GAP-287 PR-1). Ratified by the owner 2026-07-18 at 30 days.
 *
 * Deliberately wider than the subscription validation grace
 * (`LICENSE_GRACE_SUBSCRIPTION_DAYS`, default 3): the validation grace answers
 * "may you still run", the refresh-accept window answers "may you still fetch
 * your renewal". A customer returning from a month away should still be able to
 * pull their current key rather than being bricked. Beyond this window the
 * refresh path refuses and re-delivery goes through the authenticated admin
 * account page.
 */
export const REFRESH_ACCEPT_DAYS = 30;

/**
 * Refresh-path validator (GAP-287 PR-1). Verifies a presented license JWT for
 * `POST /api/license/refresh`, accepting a token whose `exp` is past by at most
 * `refreshAcceptDays` (default {@link REFRESH_ACCEPT_DAYS}).
 *
 * `expectedCustomerId` is required (fail closed). A token for customer A must
 * not verify when the caller bound customer B. An empty / missing bind returns
 * null so an unbound refresh cannot exfil another customer's current key.
 *
 * It reuses the SAME ordered multi-key verification (GAP-259 rotation
 * composition) and payload schema as {@link validateLicenseKey}. The 30-day
 * window stays so a recently-expired key can still fetch its own renewal after
 * the bind succeeds. It never mints and never grants entitlement on its own.
 */
export async function validateLicenseKeyForRefresh(
  licenseKey: string,
  publicKey: string | readonly string[],
  expectedCustomerId: string,
  refreshAcceptDays: number = REFRESH_ACCEPT_DAYS,
): Promise<LicensePayload | null> {
  const bound = expectedCustomerId.trim();
  if (bound.length === 0) return null;
  return verifyAndParseLicenseJwt(licenseKey, publicKey, refreshAcceptDays * 86_400, bound);
}

/** Authenticated operator containment: validates issuer/signature/customer, not entitlement expiry. */
export async function validateLicenseKeyForOperator(
  licenseKey: string,
  publicKey: string | readonly string[],
  expectedCustomerId: string,
): Promise<LicensePayload | null> {
  if (!expectedCustomerId.trim()) return null;
  return verifyAndParseLicenseJwt(licenseKey, publicKey, 0, expectedCustomerId, true);
}

/**
 * Shared verify + parse path for {@link validateLicenseKey} and
 * {@link validateLicenseKeyForRefresh}. The ONLY behavioral difference between
 * the two callers is `clockToleranceSeconds` — how far past `exp` a token is
 * still accepted — so the rotation-aware multi-key loop and the payload schema
 * live in exactly one place.
 */
async function verifyAndParseLicenseJwt(
  licenseKey: string,
  publicKey: string | readonly string[],
  clockToleranceSeconds: number,
  expectedCustomerId?: string,
  operator = false,
): Promise<LicensePayload | null> {
  const candidates = typeof publicKey === 'string' ? [publicKey] : [...publicKey];
  if (candidates.length === 0) return null;
  try {
    const jose = await getJose();
    // The kid header is a rotation hint: try the key whose fingerprint matches
    // first, then still fall through to the rest (a token may carry no kid).
    const header = jose.decodeProtectedHeader(licenseKey);
    const ordered = await orderCandidatesByKid(candidates, header.kid);

    let verifiedPayload: unknown = null;
    let verified = false;
    for (const candidate of ordered) {
      try {
        const key = await jose.importSPKI(candidate, 'EdDSA');
        let payload: unknown;
        if (operator) {
          const verified = await jose.compactVerify(licenseKey, key, { algorithms: ['EdDSA'] });
          const claims = JSON.parse(new TextDecoder().decode(verified.payload)) as Record<
            string,
            unknown
          >;
          if (
            claims.iss !== LICENSE_ISSUER ||
            !(
              claims.aud === LICENSE_AUDIENCE ||
              (Array.isArray(claims.aud) && claims.aud.includes(LICENSE_AUDIENCE))
            ) ||
            (claims.nbf !== undefined &&
              (typeof claims.nbf !== 'number' || claims.nbf > Date.now() / 1000))
          ) {
            continue;
          }
          payload = claims;
        } else {
          ({ payload } = await jose.jwtVerify(licenseKey, key, {
            algorithms: ['EdDSA'],
            clockTolerance: clockToleranceSeconds,
            issuer: LICENSE_ISSUER,
            audience: LICENSE_AUDIENCE,
          }));
        }
        verifiedPayload = payload;
        verified = true;
        break;
      } catch {
        // This candidate did not verify (wrong key, malformed PEM, bad
        // iss/aud, or expired beyond tolerance) — try the next before giving up.
      }
    }

    if (!verified) {
      // Rejected by every configured key. Warn once (no key material leaked)
      // to aid diagnosing a rotation where the token's signer is not yet — or
      // no longer — in REVEALUI_LICENSE_PUBLIC_KEY[_NEXT].
      if (header.kid) {
        logger.warn(
          `License JWT rejected: token kid did not verify against any of the ${candidates.length} configured public key(s). ` +
            'The signing key may not be in REVEALUI_LICENSE_PUBLIC_KEY / _NEXT.',
        );
      }
      return null;
    }

    const result = licensePayloadSchema.safeParse(verifiedPayload);
    if (!result.success) {
      return null;
    }

    // Phase 1 audit B-2: customerId binding. If the caller supplied an
    // expectation, the JWT's customerId must match exactly. This prevents
    // a leaked JWT from one customer being used to license another's
    // deployment (Forge customer-binding) or a leaked stamping-time JWT
    // being replayed against a deployment expecting a different customer.
    if (expectedCustomerId !== undefined && result.data.customerId !== expectedCustomerId) {
      logger.warn(
        `License customerId mismatch: token has "${result.data.customerId}", ` +
          `deployment expects "${expectedCustomerId}". Token rejected.`,
      );
      return null;
    }

    return result.data;
  } catch {
    return null;
  }
}

/**
 * Order candidate PEMs so the one whose `computeKeyId` fingerprint matches the
 * token's `kid` header is tried first. A perf hint only — when `kid` is absent
 * or matches nothing, the original order is preserved and the caller still
 * tries every candidate. Never throws (a malformed candidate simply does not
 * match and is left in place).
 */
async function orderCandidatesByKid(
  candidates: string[],
  kid: string | undefined,
): Promise<string[]> {
  if (!kid || candidates.length < 2) return candidates;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!candidate) continue;
    let fingerprint: string | null = null;
    try {
      fingerprint = await computeKeyId(candidate);
    } catch {
      fingerprint = null;
    }
    if (fingerprint === kid) {
      if (i === 0) return candidates;
      return [candidate, ...candidates.slice(0, i), ...candidates.slice(i + 1)];
    }
  }
  return candidates;
}

/**
 * Outcome of a signing-keypair self-test. See {@link selfVerifyLicenseKeypair}.
 */
export type KeypairCanaryResult =
  | { status: 'ok'; kid: string; verifiedKeyId: string }
  | { status: 'mismatch' }
  | { status: 'degraded'; reason: string };

/**
 * Self-test a signing keypair by signing a throwaway token with `privateKey`
 * and verifying it against the ordered `publicKeys` list — the SAME multi-key
 * path real tokens take. Used by the hosted boot canary (GAP-259 P0-4).
 *
 * Distinguishes three outcomes so the caller can react correctly:
 *  - `ok`       — a token the private key signed verifies against a configured
 *                 public key, and its kid resolves to a configured key.
 *  - `mismatch` — imports all succeeded but NO public key verifies the token:
 *                 the private key does not pair with any verification key. A
 *                 definitive fault the caller should fail loud on.
 *  - `degraded` — a jose/parse exception (malformed PEM), no public key to
 *                 verify against, or a kid outside the configured allowlist.
 *                 Ambiguous / possibly environmental; the caller should alert,
 *                 not crash.
 *
 * Never throws — every jose exception collapses to `degraded`. The parse of the
 * public PEMs happens up front precisely so a malformed public key is reported
 * as `degraded` rather than masquerading as a `mismatch` (validateLicenseKey
 * collapses import failures and signature failures alike to null). Edge-compatible.
 */
export async function selfVerifyLicenseKeypair(
  privateKey: string,
  publicKeys: readonly string[],
): Promise<KeypairCanaryResult> {
  if (publicKeys.length === 0) {
    return { status: 'degraded', reason: 'no public key configured to verify against' };
  }
  if (publicKeys.length > 2) {
    return { status: 'degraded', reason: 'too many public keys configured for the trust set' };
  }

  const jose = await getJose();
  const descriptors: LicensePublicKeyTrustManifest['keys'][number][] = [];

  // Pre-parse every public PEM so a MALFORMED public key surfaces as `degraded`
  // (a jose import exception) instead of an indistinguishable `mismatch`.
  for (const [index, pk] of publicKeys.entries()) {
    try {
      const descriptor = await describeLicensePublicKey({
        role: index === 0 ? 'current' : 'next',
        publicKey: normalizePem(pk).trim(),
      });
      await jose.importSPKI(descriptor.publicKey, 'EdDSA');
      if (descriptors.some((entry) => entry.keyId === descriptor.keyId)) {
        return { status: 'degraded', reason: 'duplicate public key identity in trust set' };
      }
      descriptors.push(descriptor);
    } catch (err) {
      return {
        status: 'degraded',
        reason: `public key import failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // First sign without a kid and identify the exact configured key that
  // verifies the private key. A kid is only a hint, so verifying against the
  // whole list without recording the matched key can accept a B-signed token
  // labeled with A's kid.
  let probe: string;
  try {
    probe = await generateLicenseKey({ tier: 'pro', customerId: 'canary' }, privateKey, 60);
  } catch (err) {
    return {
      status: 'degraded',
      reason: `canary token signing failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const matching: typeof descriptors = [];
  for (const descriptor of descriptors) {
    if (await validateLicenseKey(probe, descriptor.publicKey)) matching.push(descriptor);
  }
  if (matching.length !== 1) {
    return { status: 'mismatch' };
  }

  const matchedKey = matching[0];
  if (!matchedKey) return { status: 'mismatch' };

  // Re-sign with the exact matched key as the JWT hint, then prove that both
  // the signature and emitted hint identify that same accepted trust member.
  let token: string;
  try {
    token = await generateLicenseKey(
      { tier: 'pro', customerId: 'canary' },
      privateKey,
      60,
      matchedKey.publicKey,
    );
  } catch (err) {
    return {
      status: 'degraded',
      reason: `canary token signing failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!(await validateLicenseKey(token, matchedKey.publicKey))) {
    return { status: 'mismatch' };
  }
  const header = jose.decodeProtectedHeader(token);
  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  if (kid !== matchedKey.jwtKid) {
    return { status: 'mismatch' };
  }

  return { status: 'ok', kid, verifiedKeyId: matchedKey.keyId };
}

/**
 * Initialize the license system. Call once at application startup.
 * Reads REVEALUI_LICENSE_KEY and REVEALUI_LICENSE_PUBLIC_KEY from environment.
 *
 * @returns The resolved license tier
 */
export async function initializeLicense(): Promise<LicenseTier> {
  const licenseKey = await getLicenseKey();
  const publicKeys = getPublicKeys();

  if (!(licenseKey && publicKeys.length > 0)) {
    cachedState = {
      tier: 'free',
      payload: null,
      validatedAt: Date.now(),
      keyPresentButInvalid: false,
    };
    cachedAt = Date.now();
    return 'free';
  }

  const payload = await validateLicenseKey(licenseKey, publicKeys);

  if (!payload) {
    // Key was present but failed validation (expired beyond grace, invalid signature, etc.)
    cachedState = {
      tier: 'free',
      payload: null,
      validatedAt: Date.now(),
      keyPresentButInvalid: true,
    };
    cachedAt = Date.now();
    return 'free';
  }

  cachedState = {
    tier: payload.tier,
    payload,
    validatedAt: Date.now(),
    keyPresentButInvalid: false,
  };
  cachedAt = Date.now();

  // Clamp cache TTL to license expiry so revoked licenses don't survive the full TTL
  if (payload.exp) {
    const msUntilExpiry = payload.exp * 1000 - Date.now();
    if (msUntilExpiry > 0 && msUntilExpiry < cacheConfig.ttlMs) {
      cacheConfig = { ...cacheConfig, ttlMs: msUntilExpiry };
    }
  }

  return payload.tier;
}

function isCacheStale(): boolean {
  return cachedAt > 0 && Date.now() - cachedAt > cacheConfig.ttlMs;
}

/**
 * Re-validate the configured key. Single-flight so concurrent readers share one
 * verify. On failure, keep the last validated state (do not flap to free).
 */
function scheduleLicenseRefresh(): Promise<LicenseTier> {
  if (refreshInFlight) return refreshInFlight;
  const epoch = refreshEpoch;
  refreshInFlight = initializeLicense()
    .then((tier) => {
      if (epoch !== refreshEpoch) return cachedState.tier;
      return tier;
    })
    .catch((err: unknown) => {
      logger.warn('License revalidation failed; keeping last validated state', {
        error: err instanceof Error ? err.message : String(err),
      });
      return cachedState.tier;
    })
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

/**
 * When the cache TTL elapses, re-validate the current key instead of dropping
 * to free. Request-path readers keep the last validated tier until refresh
 * completes so a live Pro process cannot flap to free while a valid key is set.
 */
function evictStaleCache(): void {
  if (isCacheStale()) {
    void scheduleLicenseRefresh();
  }
}

/**
 * Await an in-flight or due revalidation. Tests and async request gates use
 * this so TTL expiry still proves licensed after the key is re-checked.
 */
export async function refreshLicenseIfStale(): Promise<LicenseTier> {
  if (isCacheStale() || refreshInFlight) {
    return scheduleLicenseRefresh();
  }
  return cachedState.tier;
}

/**
 * Returns the current license tier.
 * Uninitialized state is free. A stale cache keeps the last validated tier
 * and triggers revalidation of the configured key.
 */
export function getCurrentTier(): LicenseTier {
  evictStaleCache();
  return cachedState.tier;
}

/**
 * Returns the full license payload, or null if no valid license is cached.
 * Stale TTL does not clear a still-valid payload.
 */
export function getLicensePayload(): LicensePayload | null {
  evictStaleCache();
  return cachedState.payload;
}

/**
 * Returns true when `host` is covered by the license's `domains` claim.
 *
 * The single matching primitive for RevForge/Fleet domain-lock — consumed by
 * the API's `requireDomain` middleware, the admin boot check, and
 * `validateLicenseAtStartup`. Because the allowed domains come from the signed
 * JWT `domains` claim (not a separate env var), the lock is cryptographically
 * bound: it cannot be spoofed by editing an env file.
 *
 * Matching rules (no authored regex, per the fleet no-regex rule):
 * - `host` is lower-cased and stripped of any `:port` suffix
 * - `localhost` / `127.0.0.1` match only when `allowLoopback` is true (trial /
 *   unpublished). A published API with a `domains` claim must not accept a
 *   spoofed Host: localhost bypass.
 * - otherwise `host` must equal a licensed domain OR be a subdomain of one
 *   (`app.example.com` matches `example.com`)
 *
 * @param host    raw Host header value or URL hostname (a `:port` suffix is tolerated)
 * @param domains the license payload's `domains` claim
 * @param options.allowLoopback  opt-in loopback bypass (default false)
 */
export function hostMatchesLicensedDomains(
  host: string,
  domains: readonly string[],
  options: { allowLoopback?: boolean } = {},
): boolean {
  const normalized = (host.trim().toLowerCase().split(':')[0] ?? '').trim();
  if (!normalized) return false;
  if (
    options.allowLoopback === true &&
    (normalized === 'localhost' || normalized === '127.0.0.1')
  ) {
    return true;
  }
  return domains.some((domain) => {
    const d = domain.trim().toLowerCase();
    return d.length > 0 && (normalized === d || normalized.endsWith(`.${d}`));
  });
}

/**
 * Checks whether the current license is at least the given tier.
 * Also validates that the license has not expired (checks JWT exp claim).
 *
 * Subscription grace: if the JWT has expired but is within the configured
 * grace period (default 3 days), access is still allowed. Use
 * `getLicenseStatus()` to check whether the license is in grace.
 */
export function isLicensed(requiredTier: LicenseTier): boolean {
  evictStaleCache();
  const tierRank: Record<LicenseTier, number> = {
    free: 0,
    pro: 1,
    max: 2,
    enterprise: 3,
  };

  // Free tier is always available
  if (requiredTier === 'free') return true;

  // Perpetual licenses never expire  -  skip the exp check entirely
  if (!cachedState.payload?.perpetual && cachedState.payload?.exp) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (cachedState.payload.exp < nowSeconds) {
      // Expired — check subscription grace period
      const graceEndSeconds = cachedState.payload.exp + graceConfig.subscriptionDays * 86_400;
      if (nowSeconds < graceEndSeconds) {
        // Within grace — still allowed, but callers should check getLicenseStatus()
        return tierRank[cachedState.tier] >= tierRank[requiredTier];
      }
      return false;
    }
  }

  return tierRank[cachedState.tier] >= tierRank[requiredTier];
}

/**
 * Returns the full license status including mode, grace state, and read-only flag.
 *
 * Use this for UI decisions (banners, warnings) and API response headers.
 * For simple gate checks, `isLicensed()` is sufficient.
 */
export function getLicenseStatus(requiredTier: LicenseTier = 'pro'): LicenseCheckResult {
  evictStaleCache();

  const tierRank: Record<LicenseTier, number> = {
    free: 0,
    pro: 1,
    max: 2,
    enterprise: 3,
  };

  // No license configured — or key was present but failed validation
  if (!cachedState.payload) {
    if (cachedState.keyPresentButInvalid) {
      return {
        allowed: requiredTier === 'free',
        tier: 'free',
        mode: 'expired',
        reason: 'License key failed validation (expired beyond grace or invalid)',
        readOnly: false,
      };
    }
    return {
      allowed: requiredTier === 'free',
      tier: 'free',
      mode: 'missing',
      reason: 'No license configured',
      readOnly: false,
    };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);

  // Check subscription expiry + grace
  if (!cachedState.payload.perpetual && cachedState.payload.exp) {
    if (cachedState.payload.exp < nowSeconds) {
      const graceEndSeconds = cachedState.payload.exp + graceConfig.subscriptionDays * 86_400;

      if (nowSeconds < graceEndSeconds) {
        const graceRemainingMs = (graceEndSeconds - nowSeconds) * 1000;
        return {
          allowed: tierRank[cachedState.tier] >= tierRank[requiredTier],
          tier: cachedState.tier,
          mode: 'grace',
          reason: `Subscription expired, ${Math.ceil(graceRemainingMs / 86_400_000)}-day grace remaining`,
          graceRemainingMs,
          readOnly: false,
        };
      }

      return {
        allowed: requiredTier === 'free',
        tier: 'free',
        mode: 'expired',
        reason: 'Subscription expired and grace period exhausted',
        readOnly: false,
      };
    }
  }

  // Active license
  return {
    allowed: tierRank[cachedState.tier] >= tierRank[requiredTier],
    tier: cachedState.tier,
    mode: 'active',
    readOnly: false,
  };
}

/**
 * Returns the configured grace period durations.
 * Useful for API response headers and customer-facing documentation.
 */
export function getGraceConfig(): Readonly<GracePeriodConfig> {
  return graceConfig;
}

/** Effective plan limits for the current verified license, including legacy keys. */
export function getCurrentPlanLimits(): PlanLimits {
  evictStaleCache();
  if (cachedState.tier === 'free' || !cachedState.payload) {
    return getPlanLimitsForLicense(null);
  }
  if (getLicenseStatus('free').mode === 'expired') {
    return getPlanLimitsForLicense(null);
  }
  return getPlanLimitsForLicense(cachedState.payload);
}

/**
 * Compatibility getter for the maximum number of site containers.
 * Free: 1 root domain + 2 subdomains. Paid plans: unlimited, subject to domain limits.
 */
export function getMaxSites(): number {
  const limits = getCurrentPlanLimits();
  if (limits.subdomains === null || limits.rootDomains === null) return Infinity;
  return limits.rootDomains + limits.subdomains;
}

/**
 * Team seats are unlimited on every plan.
 */
export function getMaxUsers(): number {
  evictStaleCache();
  return Infinity;
}

/**
 * Returns the maximum agent tasks per billing cycle for the current license.
 * Self-hosted (Forge) deployments have unlimited agent tasks on every plan.
 * Hosted metered tasks keep their existing quotas.
 */
export function getMaxAgentTasks(): number {
  evictStaleCache();
  if (getExplicitDeploymentMode() === 'forge') return Infinity;
  if (cachedState.tier === 'enterprise') return Infinity;
  if (cachedState.tier === 'max') return 50_000;
  if (cachedState.tier === 'pro') return 10_000;
  return 0;
}

/**
 * Default subscription license JWT lifetime (seconds) — one year. Used as the
 * fallback when a subscription's billing period is unavailable at mint time (an
 * abnormal Stripe shape) so a period-bound token is never SHORTER than the
 * pre-GAP-287 behavior, and as the default lifetime for {@link generateLicenseKey}
 * when no explicit value is passed.
 */
export const DEFAULT_SUBSCRIPTION_TTL_SECONDS = 365 * 24 * 60 * 60;

/**
 * Slack added to a hosted subscription's `current_period_end` when deriving the
 * license JWT `exp` (GAP-287 PR-2). Ratified by the owner 2026-07-18 at 7 days.
 *
 * The token's lifetime equals what billing has actually granted plus this slack.
 * The slack must cover the Stripe dunning/retry window so a card that recovers
 * on retry never presents a lapsed key. Renewals advance the exp each billing
 * cycle by re-minting on `invoice.payment_succeeded`.
 */
export const RENEWAL_SLACK_DAYS = 7;
export const RENEWAL_SLACK_SECONDS = RENEWAL_SLACK_DAYS * 24 * 60 * 60;

/**
 * Default lifetime, in days, for a license JWT minted by the admin
 * `POST /generate` manual-mint endpoint when the caller does not supply an
 * explicit `expiresInDays` (GAP-287 PR-3). Ratified by the owner 2026-07-18 at
 * 90, down from the prior flat 365-day default: this is an operator tool, and
 * a short default nudges the right renewal habit for manually-issued keys. An
 * explicit `expiresInDays` on the request is always honored unchanged.
 */
export const DEFAULT_MANUAL_MINT_DAYS = 90;

/**
 * Derives the relative `expiresInSeconds` argument for {@link generateLicenseKey}
 * at the hosted subscription mint sites (GAP-287 PR-2): the token should expire
 * at `periodEnd + RENEWAL_SLACK_SECONDS`. Because generateLicenseKey interprets a
 * numeric lifetime relative to issue time, this returns that absolute bound minus
 * now.
 *
 * Falls back to {@link DEFAULT_SUBSCRIPTION_TTL_SECONDS} when `periodEnd` is
 * absent (a subscription with no billing period) so an unexpected Stripe shape
 * never mints a shorter-than-before token. Never returns a non-positive lifetime:
 * a period end already in the past floors at one second, leaving expiry to the
 * validation grace + refresh window rather than minting an already-invalid token.
 */
export function subscriptionLicenseExpiresInSeconds(
  periodEnd: Date | null | undefined,
  nowMs: number = Date.now(),
): number {
  if (!periodEnd) return DEFAULT_SUBSCRIPTION_TTL_SECONDS;
  const boundMs = periodEnd.getTime() + RENEWAL_SLACK_SECONDS * 1000;
  return Math.max(1, Math.floor((boundMs - nowMs) / 1000));
}

/**
 * Absolute epoch-second bound `periodEnd + RENEWAL_SLACK_SECONDS` a hosted
 * subscription key should reach (GAP-287 PR-2). The renewal cadence re-mints IFF
 * the stored key's `exp` is below this bound, so the comparison uses this
 * absolute form while the mint uses the relative
 * {@link subscriptionLicenseExpiresInSeconds}.
 */
export function subscriptionExpBound(periodEnd: Date): number {
  return Math.floor(periodEnd.getTime() / 1000) + RENEWAL_SLACK_SECONDS;
}

/**
 * Idempotency tolerance for the renewal re-mint decision (fast-follow from the
 * non-blocking finding on the #1978 guardrail-2 verdict). `subscriptionLicenseExpiresInSeconds`
 * floors its relative TTL to whole seconds and the JWT signer floors `exp` to
 * `iat + expiresInSeconds` at its own second granularity, so the `exp` actually
 * persisted for a subscription key can land exactly 1s below
 * {@link subscriptionExpBound}'s value even though the mint targeted that bound.
 * Without this tolerance a duplicate/retried `invoice.payment_succeeded` lands on
 * that 1s gap and re-enters the re-mint path instead of no-opping.
 */
export const RENEWAL_IDEMPOTENCY_TOLERANCE_SECONDS = 1;

/**
 * True when a stored license `exp` already covers the renewal bound, within the
 * {@link RENEWAL_IDEMPOTENCY_TOLERANCE_SECONDS} idempotency tolerance  -  i.e. the
 * renewal re-mint should be SKIPPED. `null` (perpetual token, or an undecodable
 * key) never covers, so the caller falls through to re-mint.
 */
export function coversRenewalBound(storedExp: number | null, newBound: number): boolean {
  return storedExp !== null && storedExp >= newBound - RENEWAL_IDEMPOTENCY_TOLERANCE_SECONDS;
}

/**
 * Reads the `exp` (epoch seconds) claim from a license JWT WITHOUT verifying its
 * signature. Internal use only, for the GAP-287 PR-2 renewal cadence: the token
 * comes from our OWN store and the caller needs only its expiry to decide whether
 * to re-mint — never as an authentication or entitlement decision. Returns null
 * for a perpetual token (no exp claim) or one that cannot be decoded.
 */
export async function readLicenseExp(licenseKey: string): Promise<number | null> {
  try {
    const jose = await getJose();
    const payload = jose.decodeJwt(licenseKey);
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

/**
 * Reads the `jti` claim from a license JWT WITHOUT verifying its signature.
 * Used when recording per-token denylist rows after a row-level revoke
 * (GAP-260 P4-5). Never use as an authentication decision.
 */
export async function readLicenseJti(licenseKey: string): Promise<string | null> {
  try {
    const jose = await getJose();
    const payload = jose.decodeJwt(licenseKey);
    return typeof payload.jti === 'string' && payload.jti.length > 0 ? payload.jti : null;
  } catch {
    return null;
  }
}

/**
 * Generates a signed license key JWT.
 * Server-only in practice (requires the private key) but edge-compatible —
 * `jose.importPKCS8` and `SignJWT` both run on Web Crypto.
 *
 * @param payload - License payload (tier, customerId, limits, perpetual flag)
 * @param privateKey - Ed25519 private key (PEM format)
 * @param expiresInSeconds - JWT expiration in seconds. Pass null for perpetual
 *   licenses (no exp claim). Defaults to 1 year for subscription licenses.
 * @param publicKey - Ed25519 public key (PEM format). When provided, a `kid`
 *   claim is added to the JWT header for forward-compatible key rotation.
 * @returns Signed JWT string
 */
export async function generateLicenseKey(
  payload: Omit<LicensePayload, 'iat' | 'exp' | 'jti'> & { jti?: string },
  privateKey: string,
  expiresInSeconds: number | null = DEFAULT_SUBSCRIPTION_TTL_SECONDS,
  publicKey?: string,
): Promise<string> {
  const jose = await getJose();
  const key = await jose.importPKCS8(privateKey, 'EdDSA');
  const kid = publicKey ? await computeKeyId(publicKey) : undefined;
  const header: { alg: string; kid?: string } = { alg: 'EdDSA' };
  if (kid) {
    header.kid = kid;
  }
  // Phase 1 audit B-2: every issued token carries a `jti` so it can be
  // individually revoked without rotating the vendor key. Auto-generate
  // when caller doesn't supply one (the common case).
  const jti = payload.jti ?? crypto.randomUUID();
  // Strip the optional jti from the spread so jose.setJti() is the single
  // source of the claim (avoids a duplicate field in the payload).
  const { jti: _ignoredJti, ...rest } = payload;
  const issuedAt = Math.floor(Date.now() / 1000);
  const builder = new jose.SignJWT({ ...rest })
    .setProtectedHeader(header)
    .setIssuedAt(issuedAt)
    // Phase 1 audit B-2: enforce nbf so tokens cannot be replayed pre-issue
    // by a clock-skewed client.
    .setNotBefore(issuedAt)
    .setJti(jti)
    .setIssuer(LICENSE_ISSUER)
    .setAudience(LICENSE_AUDIENCE);
  if (expiresInSeconds !== null) {
    builder.setExpirationTime(issuedAt + expiresInSeconds);
  }
  return builder.sign(key);
}

/**
 * Reset license state. Primarily for testing.
 */
export function resetLicenseState(): void {
  refreshEpoch += 1;
  refreshInFlight = null;
  cachedState = { tier: 'free', payload: null, validatedAt: null, keyPresentButInvalid: false };
  cachedAt = 0;
}
