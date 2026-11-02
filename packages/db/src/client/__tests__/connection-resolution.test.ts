/**
 * Connection-resolution regression guard.
 *
 * The audit write path installs storage through `getClient()` (see
 * apps/server/src/lib/audit-storage.ts). When the audit self-test cannot reach
 * the database the server refuses to boot, so it is load-bearing that
 * `getClient()` connects to exactly the database the environment names and is
 * never silently redirected to a different one.
 *
 * These tests pin that invariant at the client layer: a set POSTGRES_URL (or
 * DATABASE_URL) is resolved verbatim through the shared database configuration
 * owner. Conflicting aliases must fail before any connection is created.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { poolConstructor } = vi.hoisted(() => ({
  poolConstructor: vi.fn(),
}));

vi.mock('pg', () => ({
  Pool: class {
    constructor(config: { connectionString?: string }) {
      poolConstructor(config);
    }
    on(): void {}
  },
}));

vi.mock('drizzle-orm/node-postgres', () => ({
  drizzle: vi.fn(() => ({ query: {} })),
}));

vi.mock('drizzle-orm/neon-http', () => ({
  drizzle: vi.fn(() => ({ query: {} })),
}));

vi.mock('@neondatabase/serverless', () => ({
  neon: vi.fn(() => ({})),
}));

import { getClient, hasDatabaseConnectionEnv, resetClient } from '../index.js';

const SMOKE_URL = 'postgresql://test:test@localhost:5432/smoke';

function connectionStringOfLastPool(): string | undefined {
  const lastCall = poolConstructor.mock.calls.at(-1);
  return lastCall?.[0]?.connectionString;
}

describe('getClient connection resolution', () => {
  beforeEach(() => {
    resetClient();
    poolConstructor.mockClear();
    for (const key of ['POSTGRES_URL', 'DATABASE_URL'] as const) {
      Reflect.deleteProperty(process.env, key);
    }
  });

  afterEach(() => {
    for (const key of ['POSTGRES_URL', 'DATABASE_URL'] as const) {
      Reflect.deleteProperty(process.env, key);
    }
  });

  it('connects to the POSTGRES_URL database when config supplies no url (E2E audit path)', () => {
    // The E2E Smoke harness sets only POSTGRES_URL=.../smoke. The resolved pool
    // must target /smoke, never the pg-username default database ("test").
    process.env.POSTGRES_URL = SMOKE_URL;

    getClient();

    expect(connectionStringOfLastPool()).toBe(SMOKE_URL);
  });

  it('falls back to DATABASE_URL when POSTGRES_URL is absent', () => {
    const dbUrl = 'postgresql://test:test@localhost:5432/fallback';
    process.env.DATABASE_URL = dbUrl;

    getClient();

    expect(connectionStringOfLastPool()).toBe(dbUrl);
  });

  it('accepts identical aliases', () => {
    const configuredUrl = 'postgresql://test:test@localhost:5432/smoke';
    process.env.DATABASE_URL = configuredUrl;
    process.env.POSTGRES_URL = configuredUrl;

    getClient();

    expect(connectionStringOfLastPool()).toBe(configuredUrl);
  });

  it.each([
    'postgresql://test:test@localhost:5432/other-db',
    'postgresql://test:test@other-branch.neon.tech/smoke',
    'postgresql://test:test@pooled.example/smoke',
  ])('rejects a conflicting database, branch or route: %s', (url) => {
    process.env.POSTGRES_URL = SMOKE_URL;
    process.env.DATABASE_URL = url;
    expect(() => getClient()).toThrow('POSTGRES_URL and DATABASE_URL conflict');
    expect(() => hasDatabaseConnectionEnv()).toThrow('POSTGRES_URL and DATABASE_URL conflict');
    expect(poolConstructor).not.toHaveBeenCalled();
  });

  it('evaluates an explicit environment without consulting global cached configuration', () => {
    process.env.POSTGRES_URL = SMOKE_URL;
    expect(hasDatabaseConnectionEnv({})).toBe(false);
    expect(hasDatabaseConnectionEnv({ DATABASE_URL: SMOKE_URL })).toBe(true);
  });

  it('rejects an explicit URL that differs from the captured singleton identity', () => {
    process.env.POSTGRES_URL = SMOKE_URL;
    const client = getClient();
    expect(() => getClient('postgresql://user:private-secret@other.example/other')).toThrow(
      'Database client already targets a different connection',
    );
    expect(getClient(SMOKE_URL)).toBe(client);
    expect(poolConstructor).toHaveBeenCalledOnce();
  });

  it('captures the explicit singleton URL and rejects a later different request', () => {
    const client = getClient(SMOKE_URL);
    expect(getClient(SMOKE_URL)).toBe(client);
    expect(() => getClient('postgresql://other.example/other')).toThrow(
      'Database client already targets a different connection',
    );
    expect(poolConstructor).toHaveBeenCalledOnce();
  });

  it.each([
    '',
    'unknown',
    'https://example.com/database',
    'postgresql://',
    'postgresql://bad host/db',
  ])('rejects invalid selector %s', (selector) => {
    process.env.POSTGRES_URL = SMOKE_URL;
    expect(() => getClient(selector)).toThrow('Invalid database selector');
    expect(poolConstructor).not.toHaveBeenCalled();
  });

  it('throws a named error when neither config nor env provides a url', () => {
    expect(() => getClient()).toThrow('POSTGRES_URL');
  });
});
