import { describe, expect, it } from 'vitest';
import {
  classifyModelHttpError,
  isModelProviderStopCode,
  MAX_MODEL_ERROR_BYTES,
  MODEL_QUOTA_EXHAUSTED,
  MODEL_RATE_LIMITED,
  parseResetDuration,
} from './model-errors.js';

const now = Date.parse('2026-12-07T14:00:00Z');

describe('model error classification', () => {
  it('maps an exhausted quota to a stop code with no retry hint', () => {
    for (const error of [{ code: 'insufficient_quota' }, { type: 'insufficient_quota' }]) {
      const result = classifyModelHttpError({
        status: 429,
        headers: new Headers({ 'retry-after': '1' }),
        bodyText: JSON.stringify({ error: { message: 'secret text not kept', ...error } }),
        now,
      });
      expect(result).toEqual({ code: MODEL_QUOTA_EXHAUSTED });
      expect(isModelProviderStopCode(result.code)).toBe(true);
    }
  });

  it('maps a rate limit to a stop code with the longest reset hint', () => {
    expect(
      classifyModelHttpError({
        status: 429,
        headers: new Headers({
          'retry-after': '2',
          'x-ratelimit-reset-tokens': '6m0s',
          'x-ratelimit-reset-requests': '250ms',
        }),
        bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded' } }),
        now,
      }),
    ).toEqual({ code: MODEL_RATE_LIMITED, retryAfterMs: 360_000 });
    expect(
      classifyModelHttpError({
        status: 429,
        headers: new Headers({ 'retry-after-ms': '1500' }),
        bodyText: 'not json',
        now,
      }),
    ).toEqual({ code: MODEL_RATE_LIMITED, retryAfterMs: 1500 });
    expect(
      classifyModelHttpError({ status: 429, headers: new Headers(), bodyText: '', now }),
    ).toEqual({ code: MODEL_RATE_LIMITED });
  });

  it('keeps other statuses on the existing code and ignores oversized bodies', () => {
    expect(
      classifyModelHttpError({ status: 500, headers: new Headers(), bodyText: '', now }),
    ).toEqual({ code: 'review_model_http_500' });
    expect(isModelProviderStopCode('review_model_http_500')).toBe(false);
    const big = JSON.stringify({
      error: { code: 'insufficient_quota', pad: 'x'.repeat(MAX_MODEL_ERROR_BYTES) },
    });
    expect(
      classifyModelHttpError({ status: 429, headers: new Headers(), bodyText: big, now }).code,
    ).toBe(MODEL_RATE_LIMITED);
  });

  it('parses reset durations and rejects anything else', () => {
    expect(parseResetDuration('1.5s')).toBe(1500);
    expect(parseResetDuration('1h2m3s')).toBe(3_723_000);
    expect(parseResetDuration('20ms')).toBe(20);
    expect(parseResetDuration('soon')).toBeUndefined();
    expect(parseResetDuration('')).toBeUndefined();
    expect(parseResetDuration(null)).toBeUndefined();
  });
  it('maps OpenRouter missing credits (402) to the quota stop code', () => {
    const result = classifyModelHttpError({
      status: 402,
      headers: new Headers({ 'retry-after': '5' }),
      bodyText: JSON.stringify({ error: { code: 402, message: 'Insufficient credits' } }),
      now,
    });
    expect(result).toEqual({ code: MODEL_QUOTA_EXHAUSTED });
    expect(isModelProviderStopCode(result.code)).toBe(true);
    expect(
      classifyModelHttpError({ status: 402, headers: new Headers(), bodyText: '', now }),
    ).toEqual({ code: MODEL_QUOTA_EXHAUSTED });
  });

  it('treats the OpenRouter in-flight budget 402 as a bounded rate limit only with a hint', () => {
    const bodyText = JSON.stringify({
      error: {
        code: 402,
        message: 'busy',
        metadata: { limit_source: 'openrouter_in_flight_budget' },
      },
    });
    expect(
      classifyModelHttpError({
        status: 402,
        headers: new Headers({ 'retry-after': '3' }),
        bodyText,
        now,
      }),
    ).toEqual({ code: MODEL_RATE_LIMITED, retryAfterMs: 3000 });
    expect(classifyModelHttpError({ status: 402, headers: new Headers(), bodyText, now })).toEqual({
      code: MODEL_QUOTA_EXHAUSTED,
    });
  });

  it('maps an OpenRouter 429 with a numeric error code to the rate limit code', () => {
    expect(
      classifyModelHttpError({
        status: 429,
        headers: new Headers({ 'retry-after': '60' }),
        bodyText: JSON.stringify({ error: { code: 429, message: 'Rate limit exceeded' } }),
        now,
      }),
    ).toEqual({ code: MODEL_RATE_LIMITED, retryAfterMs: 60_000 });
  });
});
