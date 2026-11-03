import {
  resolveSentryEnvironment,
  resolveSentryUsageOptions,
} from '@revealui/core/sentry-environment';
import * as Sentry from '@sentry/node';

// Shared side-effect initializer, imported before the app graph by both entry points.
// Environment is not NODE_ENV: staging boots with NODE_ENV=production.
if (process.env.SENTRY_DSN) {
  const environment = resolveSentryEnvironment(process.env);
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment,
    ...resolveSentryUsageOptions({
      environment,
      productionBuild: process.env.NODE_ENV === 'production',
      performanceTracing: true,
    }),
    beforeSend(event) {
      // Don't send events in non-production environments
      if (process.env.NODE_ENV !== 'production') return null;
      // Strip sensitive headers
      if (event.request?.headers) {
        const { cookie: _, authorization: __, ...safe } = event.request.headers;
        event.request.headers = safe;
      }
      return event;
    },
  });
}
