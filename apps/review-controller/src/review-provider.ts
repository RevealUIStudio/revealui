import { GitHubAppError } from './github-app.js';

/**
 * Model providers the trusted reviewer may call.
 *
 * The provider is chosen by configuration, but every endpoint is a fixed
 * constant here. No URL is ever read from the environment, so a repository
 * variable cannot point the reviewer, its API key, or pull request content at
 * another host. An unknown provider fails closed.
 */
export const REVIEW_PROVIDER_IDS = ['openai', 'openrouter'] as const;
export type ReviewProviderId = (typeof REVIEW_PROVIDER_IDS)[number];

export interface ReviewProviderSpec {
  readonly id: ReviewProviderId;
  /** Fixed Responses API endpoint. Never configurable. */
  readonly responsesUrl: string;
  /** Environment variable that carries this provider's API key. */
  readonly apiKeyEnv: string;
  /** Receipt `system` label for reviews produced through this provider. */
  readonly receiptSystem: string;
}

const REVIEW_PROVIDERS: Readonly<Record<ReviewProviderId, ReviewProviderSpec>> = Object.freeze({
  openai: Object.freeze({
    id: 'openai',
    responsesUrl: 'https://api.openai.com/v1/responses',
    apiKeyEnv: 'OPENAI_API_KEY',
    receiptSystem: 'openai-api-trusted-reviewer-app',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    responsesUrl: 'https://openrouter.ai/api/v1/responses',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    receiptSystem: 'openrouter-api-trusted-reviewer-app',
  }),
});

/** Prefix that marks a bound model identifier as an OpenRouter model. */
export const OPENROUTER_BINDING_PREFIX = 'openrouter.';

const OPENAI_MODEL = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The only OpenRouter model the trusted reviewer may use. A repository
 * variable that names any other model stops the run, so the model cannot be
 * swapped without a reviewed code change.
 */
export const OPENROUTER_PINNED_MODEL = 'anthropic/claude-sonnet-5.5';

/**
 * Endpoint slugs the pinned model may be served from, in preference order.
 * Both are zero data retention endpoints for the pinned model. An endpoint
 * that cannot honor the strict JSON schema is skipped by require_parameters.
 */
export const OPENROUTER_PINNED_ENDPOINTS = Object.freeze([
  'google-vertex/global',
  'amazon-bedrock',
] as const);

/**
 * OpenRouter reports the serving provider by display name in
 * openrouter_metadata, not by endpoint slug. Each pinned slug maps to the one
 * display name OpenRouter lists for it on the pinned model.
 */
export const OPENROUTER_PINNED_PROVIDER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'google-vertex/global': 'Google',
  'amazon-bedrock': 'Amazon Bedrock',
});

/**
 * The model snapshot OpenRouter names for the selected endpoint in
 * openrouter_metadata. OpenRouter reports the pinned slug at the top level of
 * the response, but the selected endpoint entry carries the dated snapshot
 * (observed live on 2026-12-08 for both pinned endpoints). The selected entry
 * must name exactly this snapshot: the plain slug, another date, or any other
 * value fails. A new snapshot is accepted only through a reviewed code change.
 */
export const OPENROUTER_PINNED_MODEL_SNAPSHOT = 'anthropic/claude-sonnet-5.5-20260928';

/** Provider routing sent with every OpenRouter request. No fallback leaves the pin. */
export function openRouterPinnedRouting(): Record<string, unknown> {
  return {
    order: [...OPENROUTER_PINNED_ENDPOINTS],
    only: [...OPENROUTER_PINNED_ENDPOINTS],
    allow_fallbacks: false,
    zdr: true,
    require_parameters: true,
  };
}

const BOUND_MODEL = /^[A-Za-z0-9._-]{1,128}$/;

/** True for a string in the shape reviewModelBindingId returns. */
export function isBoundReviewModelId(value: string): boolean {
  return BOUND_MODEL.test(value);
}

export function isReviewProviderId(value: string): value is ReviewProviderId {
  return REVIEW_PROVIDER_IDS.some((id) => id === value);
}

export function parseReviewProvider(value: string | undefined): ReviewProviderId {
  const text = value?.trim() ?? '';
  if (!isReviewProviderId(text)) throw new GitHubAppError('invalid_review_provider');
  return text;
}

export function reviewProviderSpec(provider: ReviewProviderId): ReviewProviderSpec {
  if (!isReviewProviderId(provider)) throw new GitHubAppError('invalid_review_provider');
  return REVIEW_PROVIDERS[provider];
}

export function isValidReviewModel(provider: ReviewProviderId, model: string): boolean {
  if (provider === 'openai') return OPENAI_MODEL.test(model);
  if (provider !== 'openrouter') return false;
  return model === OPENROUTER_PINNED_MODEL;
}

/**
 * The model identifier written into the review binding and checked by the
 * receipt controller. OpenAI keeps the bare model name so existing bindings
 * and controller settings stay valid. OpenRouter models carry the provider in
 * the identifier, so a receipt always says which service produced the review:
 * `anthropic/claude-sonnet-5.5` binds as `openrouter.anthropic.claude-sonnet-5.5`.
 * The vendor segment never contains a dot, so the mapping is reversible.
 */
export function reviewModelBindingId(provider: ReviewProviderId, model: string): string {
  if (!isValidReviewModel(provider, model)) throw new GitHubAppError('invalid_model_configuration');
  const bound =
    provider === 'openrouter' ? `${OPENROUTER_BINDING_PREFIX}${model.replace('/', '.')}` : model;
  if (!BOUND_MODEL.test(bound)) throw new GitHubAppError('invalid_model_configuration');
  return bound;
}

/** Receipt `system` label for a bound model identifier. */
export function reviewSystemForBoundModel(boundModel: string): string {
  return boundModel.startsWith(OPENROUTER_BINDING_PREFIX)
    ? REVIEW_PROVIDERS.openrouter.receiptSystem
    : REVIEW_PROVIDERS.openai.receiptSystem;
}

/**
 * OpenRouter reports the model that served the request. Any other value,
 * including a dated snapshot of the same model, would make the binding
 * dishonest, so only the exact requested slug is accepted. OpenAI responses
 * keep the existing behavior and are not compared.
 */
export function responseModelMatches(
  provider: ReviewProviderId,
  requested: string,
  returned: unknown,
): boolean {
  if (provider !== 'openrouter') return true;
  return typeof returned === 'string' && returned === requested;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The serving provider must be inside the pin. OpenRouter reports it only when
 * the request opts in with the metadata header, under
 * openrouter_metadata.endpoints.available, where exactly one entry carries
 * selected: true. Missing metadata, no selected entry, more than one, a
 * provider outside the pin, or an endpoint model other than
 * OPENROUTER_PINNED_MODEL_SNAPSHOT all fail.
 */
export function responseProviderMatches(
  provider: ReviewProviderId,
  requested: string,
  response: Record<string, unknown>,
): boolean {
  if (provider !== 'openrouter') return true;
  const metadata = response.openrouter_metadata;
  if (!isRecord(metadata)) return false;
  if (metadata.requested !== undefined && metadata.requested !== requested) return false;
  const endpoints = metadata.endpoints;
  if (!(isRecord(endpoints) && Array.isArray(endpoints.available))) return false;
  const selected = endpoints.available.filter(
    (entry) => isRecord(entry) && entry.selected === true,
  );
  if (selected.length !== 1) return false;
  const chosen = selected[0];
  if (!isRecord(chosen) || chosen.model !== OPENROUTER_PINNED_MODEL_SNAPSHOT) return false;
  const allowed = Object.values(OPENROUTER_PINNED_PROVIDER_NAMES);
  return typeof chosen.provider === 'string' && allowed.includes(chosen.provider);
}
