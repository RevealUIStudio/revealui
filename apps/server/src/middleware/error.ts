import { logger } from '@revealui/core/observability/logger';
import { getClient } from '@revealui/db';
import { errorEvents } from '@revealui/db/schema';
import * as Sentry from '@sentry/node';
import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { asLLMNotConfigured } from '../lib/llm-not-configured.js';
import { stripQuery } from '../lib/sentry-scrub.js';

export interface APIErrorResponse {
  success: false;
  error: string;
  code: string;
  details?: unknown;
  requestId?: string;
}

/** Fire-and-forget  -  persist to error_events without blocking the response. */
function persistError(
  level: 'warn' | 'error' | 'fatal',
  message: string,
  stack: string | undefined,
  requestId: string | undefined,
  url: string | undefined,
) {
  (async () => {
    try {
      const db = getClient();
      await db.insert(errorEvents).values({
        id: crypto.randomUUID(),
        level,
        message,
        stack,
        app: 'api',
        context: 'server',
        environment: process.env.NODE_ENV ?? 'production',
        url,
        requestId,
      });
    } catch (dbErr) {
      // Log the error code only: a driver message can echo query parameters.
      const code = (dbErr as { code?: unknown } | null)?.code;
      logger.error('error-handler: failed to persist error event', undefined, {
        code: typeof code === 'string' ? code : 'none',
      });
    }
  })();
}

export const errorHandler: ErrorHandler = (err, c) => {
  const requestId = c.get('requestId') as string | undefined;
  const error = err instanceof Error ? err : new Error(String(err));
  // The query string can hold user input; it goes to neither Sentry nor error_events.
  const url = stripQuery(c.req.url);
  logger.error('API Error', error, { requestId });

  // Handle HTTP exceptions
  if (err instanceof HTTPException) {
    // Only persist 5xx server errors  -  4xx are client mistakes, not bugs
    if (err.status >= 500) {
      Sentry.captureException(err, { extra: { requestId, url } });
      persistError('error', err.message, err.stack, requestId, url);
    }
    return c.json(
      {
        success: false as const,
        error: err.message,
        code: `HTTP_${err.status}`,
        requestId,
      } satisfies APIErrorResponse,
      err.status,
    );
  }

  // Handle validation errors  -  client mistake, no persist.
  // Read `.name`/`.message` from the normalized `error`, not the raw `err`:
  // a thrown `null`/`undefined` (err) would make `err.name` throw, crashing the
  // handler on exactly the non-Error throws line 49's normalization exists to
  // absorb. A real ZodError is an Error, so `error === err` and this is equivalent.
  if (error.name === 'ZodError') {
    // Strip field-level details in production to avoid leaking schema information
    let details: unknown;
    if (process.env.NODE_ENV !== 'production') {
      try {
        details = JSON.parse(error.message);
      } catch {
        details = error.message;
      }
    }
    return c.json(
      {
        success: false as const,
        error: 'Validation failed',
        code: 'VALIDATION_ERROR',
        ...(details !== undefined && { details }),
        requestId,
      } satisfies APIErrorResponse,
      400,
    );
  }

  // Missing account key, or a hosted refusal of the deployment env model key.
  // Configuration, not a server fault: 409, and do not persist it as an outage.
  const notConfigured = asLLMNotConfigured(err);
  if (notConfigured) {
    return c.json(notConfigured, 409);
  }

  // Unhandled server error  -  persist and report to Sentry
  Sentry.captureException(error, { extra: { requestId, url } });
  persistError('error', error.message, error.stack, requestId, url);

  return c.json(
    {
      success: false as const,
      error: 'An error occurred while processing your request',
      code: 'INTERNAL_ERROR',
      requestId,
    } satisfies APIErrorResponse,
    500,
  );
};
