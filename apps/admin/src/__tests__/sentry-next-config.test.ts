// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('@sentry/nextjs');
  vi.doUnmock('@sentry/nextjs/config');
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('surfaces a configured Sentry wrapper failure instead of silently building without it', async () => {
  const withSentryConfig = () => {
    throw new Error('synthetic Sentry configuration failure');
  };
  vi.doMock('@sentry/nextjs', () => ({ default: { withSentryConfig }, withSentryConfig }));
  vi.doMock('@sentry/nextjs/config', () => ({ withSentryConfig }));
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://synthetic@example.invalid/1');
  await expect(import('../../next.config.mjs')).rejects.toThrow(
    'synthetic Sentry configuration failure',
  );
});

describe('installed SDK composition', () => {
  beforeAll(async () => {
    // Prepare the installed dependency under the maintained setup-hook bound.
    // Each test still imports and exercises the actual project configuration.
    vi.doUnmock('@sentry/nextjs/config');
    await import('@sentry/nextjs/config');
  });

  it.each([false, true])(
    'composes the actual installed SDK with RevealUI (Turbopack: %s)',
    async (turbopack) => {
      vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://synthetic@example.invalid/1');
      vi.stubEnv('SENTRY_AUTH_TOKEN', '');
      vi.stubEnv('TURBOPACK', turbopack ? '1' : '0');
      const { default: config } = await import('../../next.config.mjs');
      expect(config.output).toBe('standalone');
      expect(config.experimental).toMatchObject({
        clientTraceMetadata: expect.arrayContaining(['baggage', 'sentry-trace']),
      });
      expect(config.webpack).toBeTypeOf('function');
      if (turbopack) {
        expect(config).toMatchObject({
          compiler: { runAfterProductionCompile: expect.any(Function) },
        });
      }
    },
  );
});
