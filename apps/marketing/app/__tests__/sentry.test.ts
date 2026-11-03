import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureRenderError, initSentry } from '../lib/sentry';

type Options = NonNullable<Parameters<typeof import('@sentry/react').init>[0]>;
const { init } = vi.hoisted(() => ({ init: vi.fn<(options: Options) => void>() }));
vi.mock('@sentry/react', () => ({ init }));

beforeEach(() => {
  init.mockClear();
  vi.stubEnv('VITE_SENTRY_DSN', 'https://synthetic@example.invalid/1');
  vi.stubEnv('VITE_SENTRY_ENVIRONMENT', 'production');
  vi.stubEnv('VITE_COMPLIANCE_PROFILE', 'standard');
  vi.stubEnv('PROD', true);
});
afterEach(() => vi.unstubAllEnvs());

it('retains errors without enabling optional browser products', () => {
  initSentry();
  const options = init.mock.calls[0]?.[0];
  expect(options).toMatchObject({
    enabled: true,
    sampleRate: 1,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    enableLogs: false,
    enableMetrics: false,
  });
  expect(
    options?.tracesSampler?.({ name: '/', parentSampled: true, inheritOrSampleWith: () => 1 }),
  ).toBe(0);
  expect(options?.beforeSend?.({ type: undefined, message: 'render error' }, {})).toEqual({
    message: 'render error',
  });
});

it('disables development telemetry, including non-error products', () => {
  vi.stubEnv('PROD', false);
  initSentry();
  const options = init.mock.calls[0]?.[0];
  expect(options?.enabled).toBe(false);
  expect(options?.beforeSend?.({ type: undefined, message: 'local error' }, {})).toBeNull();
});

it('stays dormant without a configured DSN', () => {
  vi.stubEnv('VITE_SENTRY_DSN', '');
  initSentry();
  expect(init).not.toHaveBeenCalled();
});

it('keeps HIPAA error tracking dormant even when called outside the guarded entry point', () => {
  vi.stubEnv('VITE_COMPLIANCE_PROFILE', 'hipaa');
  initSentry();
  expect(init).not.toHaveBeenCalled();
  expect(() => captureRenderError(new Error('private error'), {})).not.toThrow();
});
