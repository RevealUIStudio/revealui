import { describe, expect, it } from 'vitest';
import {
  isValidReviewModel,
  OPENROUTER_PINNED_ENDPOINTS,
  OPENROUTER_PINNED_MODEL,
  OPENROUTER_PINNED_MODEL_SNAPSHOT,
  OPENROUTER_PINNED_PROVIDER_NAMES,
  openRouterPinnedRouting,
  parseReviewProvider,
  REVIEW_PROVIDER_IDS,
  responseModelMatches,
  responseProviderMatches,
  reviewModelBindingId,
  reviewProviderSpec,
  reviewSystemForBoundModel,
} from './review-provider.js';

describe('review provider allowlist', () => {
  it('maps each provider to one fixed https endpoint', () => {
    expect(REVIEW_PROVIDER_IDS).toEqual(['openai', 'openrouter']);
    expect(reviewProviderSpec('openai').responsesUrl).toBe('https://api.openai.com/v1/responses');
    expect(reviewProviderSpec('openrouter').responsesUrl).toBe(
      'https://openrouter.ai/api/v1/responses',
    );
    expect(reviewProviderSpec('openai').apiKeyEnv).toBe('OPENAI_API_KEY');
    expect(reviewProviderSpec('openrouter').apiKeyEnv).toBe('OPENROUTER_API_KEY');
    expect(Object.isFrozen(reviewProviderSpec('openrouter'))).toBe(true);
  });

  it('fails closed on an unknown, empty, or prototype provider name', () => {
    expect(parseReviewProvider(' openrouter ')).toBe('openrouter');
    for (const value of [
      undefined,
      '',
      'OpenAI',
      'anthropic',
      'https://evil.example/v1',
      'constructor',
      '__proto__',
    ]) {
      expect(() => parseReviewProvider(value)).toThrow('invalid_review_provider');
    }
    expect(() => reviewProviderSpec('toString' as 'openai')).toThrow('invalid_review_provider');
  });

  it('accepts only fixed model names for each provider', () => {
    expect(isValidReviewModel('openai', 'gpt-6.1-sol')).toBe(true);
    expect(isValidReviewModel('openai', 'anthropic/claude-sonnet-5.5')).toBe(false);
    expect(isValidReviewModel('openrouter', 'anthropic/claude-sonnet-5.5')).toBe(true);
    for (const model of [
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5-20261201',
      ' anthropic/claude-sonnet-5.5',
      'claude-sonnet-5.5',
      'anthropic/claude-sonnet-5.5:free',
      '~anthropic/claude-sonnet-latest',
      'openrouter/auto',
      'anthropic/claude/sonnet',
      'Anthropic/claude-sonnet-5.5',
      'anthropic/',
      '',
    ]) {
      expect(isValidReviewModel('openrouter', model)).toBe(false);
    }
  });

  it('binds OpenRouter models with the provider and keeps OpenAI names unchanged', () => {
    expect(reviewModelBindingId('openai', 'gpt-6.1-sol')).toBe('gpt-6.1-sol');
    expect(reviewModelBindingId('openrouter', 'anthropic/claude-sonnet-5.5')).toBe(
      'openrouter.anthropic.claude-sonnet-5.5',
    );
    expect(() => reviewModelBindingId('openrouter', 'openrouter/auto')).toThrow(
      'invalid_model_configuration',
    );
    expect(() => reviewModelBindingId('openrouter', `a/${'b'.repeat(120)}`)).toThrow(
      'invalid_model_configuration',
    );
  });

  it('labels receipts with the service that produced the review', () => {
    expect(reviewSystemForBoundModel('gpt-6.1-sol')).toBe('openai-api-trusted-reviewer-app');
    expect(reviewSystemForBoundModel('openrouter.anthropic.claude-sonnet-5.5')).toBe(
      'openrouter-api-trusted-reviewer-app',
    );
  });

  it('accepts only the requested OpenRouter model in a response', () => {
    const slug = 'anthropic/claude-sonnet-5.5';
    expect(responseModelMatches('openrouter', slug, slug)).toBe(true);
    expect(responseModelMatches('openrouter', slug, `${slug}-20261201`)).toBe(false);
    expect(responseModelMatches('openrouter', slug, 'anthropic/claude-haiku-5')).toBe(false);
    expect(responseModelMatches('openrouter', slug, `${slug}-mini`)).toBe(false);
    expect(responseModelMatches('openrouter', slug, undefined)).toBe(false);
    expect(responseModelMatches('openai', 'gpt-6.1-sol', undefined)).toBe(true);
  });

  it('pins one model and the exact provider routing', () => {
    expect(OPENROUTER_PINNED_MODEL).toBe('anthropic/claude-sonnet-5.5');
    expect(OPENROUTER_PINNED_ENDPOINTS).toEqual(['google-vertex/global', 'amazon-bedrock']);
    expect(Object.isFrozen(OPENROUTER_PINNED_ENDPOINTS)).toBe(true);
    expect(openRouterPinnedRouting()).toEqual({
      order: ['google-vertex/global', 'amazon-bedrock'],
      only: ['google-vertex/global', 'amazon-bedrock'],
      allow_fallbacks: false,
      zdr: true,
      require_parameters: true,
    });
    expect(Object.keys(OPENROUTER_PINNED_PROVIDER_NAMES)).toEqual([...OPENROUTER_PINNED_ENDPOINTS]);
    const routing = openRouterPinnedRouting();
    (routing.only as string[]).push('anthropic');
    expect(openRouterPinnedRouting().only).toEqual(['google-vertex/global', 'amazon-bedrock']);
  });

  it('accepts only a serving provider inside the pin', () => {
    const slug = OPENROUTER_PINNED_MODEL;
    const snapshot = OPENROUTER_PINNED_MODEL_SNAPSHOT;
    const served = (available: unknown, extra: Record<string, unknown> = {}) => ({
      model: slug,
      openrouter_metadata: { requested: slug, endpoints: { available, total: 3 }, ...extra },
    });
    const entry = (provider: string, selected: boolean, model = snapshot) => ({
      provider,
      model,
      selected,
    });
    // Shape of the live OpenRouter routing metadata captured on 2026-12-08:
    // the top-level model and metadata.requested are the slug; both endpoint
    // entries carry the dated snapshot.
    expect(
      responseProviderMatches(
        'openrouter',
        slug,
        served([entry('Google', true), entry('Amazon Bedrock', false)]),
      ),
    ).toBe(true);
    expect(
      responseProviderMatches(
        'openrouter',
        slug,
        served([entry('Google', false), entry('Amazon Bedrock', true)]),
      ),
    ).toBe(true);
    for (const response of [
      { model: slug },
      { model: slug, openrouter_metadata: null },
      { model: slug, openrouter_metadata: { requested: slug } },
      served('Google'),
      served([]),
      served([entry('Google', false)]),
      served([entry('Anthropic', true)]),
      served([entry('Azure', true)]),
      served([entry('google-vertex/global', true)]),
      served([entry('Google', true), entry('Amazon Bedrock', true)]),
      served([entry('Google', true, 'anthropic/claude-haiku-5')]),
      served([entry('Google', true)], { requested: 'anthropic/claude-opus-5.5' }),
      served([{ provider: 'Google', model: snapshot, selected: 'true' }]),
    ]) {
      expect(responseProviderMatches('openrouter', slug, response)).toBe(false);
    }
    expect(responseProviderMatches('openai', 'gpt-6.1-sol', {})).toBe(true);
  });

  it('accepts only the pinned model snapshot on the selected endpoint', () => {
    const slug = OPENROUTER_PINNED_MODEL;
    const snapshot = OPENROUTER_PINNED_MODEL_SNAPSHOT;
    expect(snapshot).toBe('anthropic/claude-sonnet-5.5-20260928');
    expect(snapshot).not.toBe(slug);
    const served = (available: unknown) => ({
      model: slug,
      openrouter_metadata: { requested: slug, endpoints: { available, total: 10 } },
    });
    const entry = (provider: string, model: unknown, selected = true) => ({
      provider,
      model,
      selected,
    });
    // Exact snapshot passes on each pinned endpoint.
    expect(responseProviderMatches('openrouter', slug, served([entry('Google', snapshot)]))).toBe(
      true,
    );
    expect(
      responseProviderMatches('openrouter', slug, served([entry('Amazon Bedrock', snapshot)])),
    ).toBe(true);
    for (const endpointModel of [
      // The plain slug in the endpoint field is not the pinned snapshot.
      slug,
      // Another dated snapshot of the same model.
      `${slug}-20260927`,
      `${slug}-20261201`,
      // Near misses.
      `${snapshot}-`,
      `${snapshot} `,
      snapshot.toUpperCase(),
      'anthropic/claude-sonnet-5.5-latest',
      undefined,
      null,
      20260928,
    ]) {
      expect(
        responseProviderMatches('openrouter', slug, served([entry('Google', endpointModel)])),
      ).toBe(false);
      expect(
        responseProviderMatches(
          'openrouter',
          slug,
          served([entry('Amazon Bedrock', endpointModel)]),
        ),
      ).toBe(false);
    }
    // The snapshot on an unselected entry does not rescue a selected entry
    // that names something else.
    expect(
      responseProviderMatches(
        'openrouter',
        slug,
        served([entry('Google', slug), entry('Amazon Bedrock', snapshot, false)]),
      ),
    ).toBe(false);
    // A provider outside the pin fails even with the exact snapshot.
    for (const provider of ['Anthropic', 'Azure', 'google-vertex/global']) {
      expect(responseProviderMatches('openrouter', slug, served([entry(provider, snapshot)]))).toBe(
        false,
      );
    }
  });

  it('keeps the top-level response model check on the requested slug', () => {
    const slug = OPENROUTER_PINNED_MODEL;
    expect(responseModelMatches('openrouter', slug, slug)).toBe(true);
    expect(responseModelMatches('openrouter', slug, OPENROUTER_PINNED_MODEL_SNAPSHOT)).toBe(false);
  });
});
