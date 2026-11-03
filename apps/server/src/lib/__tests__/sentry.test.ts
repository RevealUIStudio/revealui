import type { NodeOptions } from '@sentry/node';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { init } = vi.hoisted(() => ({ init: vi.fn<(options: NodeOptions) => void>() }));
vi.mock('@sentry/node', () => ({ init }));

beforeEach(() => {
  vi.resetModules();
  init.mockClear();
  vi.stubEnv('SENTRY_DSN', 'https://synthetic@example.invalid/1');
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('SENTRY_ENVIRONMENT', 'production');
});
afterEach(() => vi.unstubAllEnvs());

it('initializes one shared client when both entry points import the initializer', async () => {
  await import('../sentry.js');
  await import('../sentry.js');
  expect(init).toHaveBeenCalledTimes(1);
  const options = init.mock.calls[0]?.[0];
  expect(options).toMatchObject({
    enabled: true,
    sampleRate: 1,
    enableLogs: false,
    enableMetrics: false,
  });
  expect(
    options?.tracesSampler?.({
      name: '/checkout',
      parentSampled: true,
      inheritOrSampleWith: () => 1,
    }),
  ).toBe(0.01);
  expect(options?.beforeSend?.({ type: undefined, message: 'payment failure' }, {})).toEqual({
    message: 'payment failure',
  });
});

it('does not initialize without a DSN', async () => {
  vi.stubEnv('SENTRY_DSN', '');
  await import('../sentry.js');
  expect(init).not.toHaveBeenCalled();
});

it('disables local ingestion even with a production label', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  await import('../sentry.js');
  const options = init.mock.calls[0]?.[0];
  expect(options?.enabled).toBe(false);
  expect(options?.beforeSend?.({ type: undefined, message: 'local error' }, {})).toBeNull();
});

it('retains staging errors without production trace sampling', async () => {
  vi.stubEnv('SENTRY_ENVIRONMENT', 'staging');
  await import('../sentry.js');
  const options = init.mock.calls[0]?.[0];
  expect(options?.enabled).toBe(true);
  expect(
    options?.tracesSampler?.({
      name: '/checkout',
      parentSampled: true,
      inheritOrSampleWith: () => 1,
    }),
  ).toBe(0);
  expect(options?.beforeSend?.({ type: undefined, message: 'staging error' }, {})).toEqual({
    message: 'staging error',
  });
});
