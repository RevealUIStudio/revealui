import { describe, expect, it } from 'vitest';
import {
  isValidReviewModel,
  parseReviewProvider,
  REVIEW_PROVIDER_IDS,
  responseModelMatches,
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
    expect(isValidReviewModel('openrouter', 'anthropic/claude-opus-5.5')).toBe(true);
    for (const model of [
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
    expect(responseModelMatches('openrouter', slug, `${slug}-20261201`)).toBe(true);
    expect(responseModelMatches('openrouter', slug, 'anthropic/claude-haiku-5')).toBe(false);
    expect(responseModelMatches('openrouter', slug, `${slug}-mini`)).toBe(false);
    expect(responseModelMatches('openrouter', slug, undefined)).toBe(false);
    expect(responseModelMatches('openai', 'gpt-6.1-sol', undefined)).toBe(true);
  });
});
