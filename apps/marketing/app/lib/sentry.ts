// Error reporting only. Replay, profiling, logs and browser tracing stay off.
// Optional analytics consent is owned by ConsentGatedTelemetry and analytics.ts.

import {
  resolveSentryEnvironment,
  resolveSentryUsageOptions,
} from '@revealui/core/sentry-environment';
import * as Sentry from '@sentry/react';
import { isHipaaComplianceProfile } from './compliance';

export function initSentry(): void {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn || isHipaaComplianceProfile()) {
    // Vite embeds the DSN at build time; configuration changes require a rebuild.
    return;
  }

  const environment = resolveSentryEnvironment({
    SENTRY_ENVIRONMENT: import.meta.env.VITE_SENTRY_ENVIRONMENT,
    NODE_ENV: import.meta.env.PROD ? 'production' : 'development',
    REVEALUI_API_URL: import.meta.env.VITE_API_URL,
    NEXT_PUBLIC_SERVER_URL: import.meta.env.VITE_ADMIN_URL,
  });
  Sentry.init({
    dsn,
    environment,
    ...resolveSentryUsageOptions({ environment, productionBuild: import.meta.env.PROD }),
    // Common low-value noise we never want to page on.
    ignoreErrors: [
      // String substring matches — Sentry treats strings as substring includes.
      'Non-Error promise rejection captured',
      'NetworkError',
      'Failed to fetch',
      // REGEX-CONFIG-BOUNDARY: third-party-API regex string passed to Sentry SDK config.
      // Filters out errors thrown from browser extensions, which we cannot fix.
      /extensions\//i,
    ],
    beforeSend(event) {
      // Never send dev errors to the production Sentry project.
      if (!import.meta.env.PROD) {
        return null;
      }
      // Redact request cookies + auth headers if Sentry inferred them.
      const request = event.request;
      if (request) {
        if (request.cookies) {
          request.cookies = undefined;
        }
        if (request.headers) {
          const redacted: Record<string, string> = {};
          for (const [key, value] of Object.entries(request.headers)) {
            if (key.toLowerCase() === 'authorization') {
              redacted[key] = '[REDACTED]';
            } else {
              redacted[key] = value as string;
            }
          }
          request.headers = redacted;
        }
      }
      return event;
    },
  });
}

/**
 * Reports an error to Sentry if the SDK was initialised. No-op otherwise.
 * Used by the marketing ErrorBoundary's `componentDidCatch` so render errors
 * land in Sentry without crashing the page if the SDK is dormant.
 */
export function captureRenderError(error: Error, info: { componentStack?: string | null }): void {
  if (!import.meta.env.VITE_SENTRY_DSN || isHipaaComplianceProfile()) {
    return;
  }
  Sentry.withScope((scope) => {
    if (info.componentStack) {
      scope.setExtra('componentStack', info.componentStack);
    }
    Sentry.captureException(error);
  });
}
