/**
 * Classify a refused model API response without keeping its body.
 *
 * A 429 from the model API means one of two different things. An exhausted
 * quota or billing cap does not recover by waiting a few seconds, so the sweep
 * must stop and a human must act. A per-minute rate limit recovers, so a short,
 * bounded wait is safe. OpenRouter reports missing credits as 402, which is
 * also an exhausted quota, except its in-flight budget limit, which carries a
 * Retry-After hint and recovers like a rate limit. Only the provider's error
 * code and limit source are read; the body is never logged or stored.
 */
export const MODEL_QUOTA_EXHAUSTED = 'review_model_quota_exhausted';
export const MODEL_RATE_LIMITED = 'review_model_rate_limited';

/** Codes that mean the provider refused this run. The next PR would fail the same way. */
export const MODEL_PROVIDER_STOP_CODES = [MODEL_QUOTA_EXHAUSTED, MODEL_RATE_LIMITED] as const;

export function isModelProviderStopCode(code: string): boolean {
  return MODEL_PROVIDER_STOP_CODES.some((item) => item === code);
}

/** Longest wait one retry may take. Longer hints stop the run instead. */
export const MAX_MODEL_RETRY_WAIT_MS = 60_000;
/** Retries after the first rate-limited call, per model call. */
export const MAX_MODEL_RATE_LIMIT_RETRIES = 2;
/** Bytes of an error body read to find the provider code. */
export const MAX_MODEL_ERROR_BYTES = 16 * 1024;

const QUOTA_CODES = new Set(['insufficient_quota', 'billing_hard_limit_reached']);
/** OpenRouter 402 limit source that recovers after its Retry-After hint. */
const IN_FLIGHT_BUDGET = 'openrouter_in_flight_budget';

export interface ModelHttpError {
  code: string;
  retryAfterMs?: number;
}

interface ProviderErrorDetail {
  code?: unknown;
  type?: unknown;
  metadata?: unknown;
}

function providerError(bodyText: string): ProviderErrorDetail | undefined {
  if (bodyText.length === 0 || bodyText.length > MAX_MODEL_ERROR_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(bodyText);
    if (typeof value !== 'object' || value === null || !('error' in value)) return undefined;
    const error = (value as { error: unknown }).error;
    if (typeof error !== 'object' || error === null) return undefined;
    return error as ProviderErrorDetail;
  } catch {
    return undefined;
  }
}

function providerErrorCode(bodyText: string): string {
  const record = providerError(bodyText);
  if (!record) return '';
  if (typeof record.code === 'string' && QUOTA_CODES.has(record.code)) return record.code;
  if (typeof record.type === 'string' && QUOTA_CODES.has(record.type)) return record.type;
  return '';
}

function providerLimitSource(bodyText: string): string {
  const metadata = providerError(bodyText)?.metadata;
  if (typeof metadata !== 'object' || metadata === null) return '';
  const source = (metadata as { limit_source?: unknown }).limit_source;
  return typeof source === 'string' ? source : '';
}

/** Parse "1.5s", "6m0s", "250ms", "1h2m3s" style reset hints into milliseconds. */
export function parseResetDuration(value: string | null): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (!/^(\d+(\.\d+)?(ms|h|m|s))+$/.test(text)) return undefined;
  let total = 0;
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    const amount = Number(match[1]);
    const unit = match[2];
    total +=
      unit === 'ms'
        ? amount
        : unit === 's'
          ? amount * 1000
          : unit === 'm'
            ? amount * 60_000
            : amount * 3_600_000;
  }
  return Number.isFinite(total) && total >= 0 ? Math.ceil(total) : undefined;
}

function retryAfterMs(headers: Headers, now: number): number | undefined {
  const candidates: number[] = [];
  const ms = Number(headers.get('retry-after-ms'));
  if (headers.get('retry-after-ms') !== null && Number.isFinite(ms) && ms >= 0) candidates.push(ms);
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) candidates.push(seconds * 1000);
    else {
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) candidates.push(Math.max(0, date - now));
    }
  }
  for (const name of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']) {
    const parsed = parseResetDuration(headers.get(name));
    if (parsed !== undefined) candidates.push(parsed);
  }
  return candidates.length > 0 ? Math.ceil(Math.max(...candidates)) : undefined;
}

export function classifyModelHttpError(input: {
  status: number;
  headers: Headers;
  bodyText: string;
  now: number;
}): ModelHttpError {
  if (input.status === 402) {
    const wait =
      providerLimitSource(input.bodyText) === IN_FLIGHT_BUDGET
        ? retryAfterMs(input.headers, input.now)
        : undefined;
    return wait === undefined
      ? { code: MODEL_QUOTA_EXHAUSTED }
      : { code: MODEL_RATE_LIMITED, retryAfterMs: wait };
  }
  if (input.status !== 429) return { code: `review_model_http_${input.status}` };
  if (providerErrorCode(input.bodyText)) return { code: MODEL_QUOTA_EXHAUSTED };
  const wait = retryAfterMs(input.headers, input.now);
  return wait === undefined
    ? { code: MODEL_RATE_LIMITED }
    : { code: MODEL_RATE_LIMITED, retryAfterMs: wait };
}

/** Read at most MAX_MODEL_ERROR_BYTES of an error body. Never throws. */
export async function readBoundedErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') > MAX_MODEL_ERROR_BYTES ? '' : text;
  } catch {
    return '';
  }
}
