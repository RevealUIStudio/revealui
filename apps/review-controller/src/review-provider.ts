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
// One vendor segment and one model segment. Variant suffixes (":free"),
// floating aliases ("~vendor/latest") and OpenRouter's own routers
// ("openrouter/auto") are refused because they do not name one fixed model.
const OPENROUTER_MODEL = /^([a-z0-9][a-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const BOUND_MODEL = /^[A-Za-z0-9._-]{1,128}$/;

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
  const match = OPENROUTER_MODEL.exec(model);
  return match !== null && match[1] !== 'openrouter';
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
 * OpenRouter reports the model that served the request. A different model
 * would make the binding dishonest, so only the requested slug, or the same
 * slug with a dated snapshot suffix, is accepted. OpenAI responses keep the
 * existing behavior and are not compared.
 */
export function responseModelMatches(
  provider: ReviewProviderId,
  requested: string,
  returned: unknown,
): boolean {
  if (provider !== 'openrouter') return true;
  if (typeof returned !== 'string') return false;
  if (returned === requested) return true;
  return (
    returned.startsWith(`${requested}-`) &&
    /^[0-9-]{4,16}$/.test(returned.slice(requested.length + 1))
  );
}
