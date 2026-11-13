/**
 * Real PostgreSQL 18 regression tests. Opt in with AUTH_STORAGE_TEST_DATABASE_URL
 * pointing to a disposable loopback database named revealui_auth_storage_test.
 * Never reads the application's database environment variables. Each run owns
 * only its uniquely named schema; no existing tables are migrated or removed.
 * Run: pnpm --filter @revealui/auth test src/__tests__/database-storage.postgres.test.ts
 */
import { randomUUID } from 'node:crypto';
import * as dbClient from '@revealui/db/client';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Explicit constructor URLs are mandatory in this suite; never resolve app config.
vi.mock('@revealui/config', () => ({ default: { database: { url: '' } } }));

import {
  getFailedAttemptCount,
  isAccountLocked,
  recordFailedAttempt,
} from '../server/brute-force.js';
import { checkRateLimit, getRateLimitStatus } from '../server/rate-limit.js';
import { DatabaseStorage } from '../server/storage/database.js';
import { resetStorage, setStorage } from '../server/storage/index.js';

const connectionString = process.env.AUTH_STORAGE_TEST_DATABASE_URL;
const schemaName = `auth_storage_${randomUUID().split('-').join('')}`;
const concurrency = 8;

describe.skipIf(!connectionString)('DatabaseStorage on independent PostgreSQL connections', () => {
  let admin: dbClient.Database;
  const clients: dbClient.Database[] = [];
  const stores: DatabaseStorage[] = [];
  let schemaCreated = false;
  let backendPids: number[];

  beforeAll(async () => {
    // Restrict both the host and database name before constructing any clients.
    const url = new URL(connectionString ?? '');
    if (
      !(
        ['postgres:', 'postgresql:'].includes(url.protocol) &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ) ||
      url.pathname !== '/revealui_auth_storage_test' ||
      url.search
    ) {
      throw new Error(
        'Auth storage tests require a disposable loopback database named revealui_auth_storage_test with no URL options',
      );
    }
    admin = dbClient.createRestClient({ connectionString: url.href, poolMax: 1 });
    const server = await admin.execute<{ version: string; versionNum: number }>(sql`
      SELECT current_setting('server_version') AS version,
        current_setting('server_version_num')::integer AS "versionNum"
    `);
    const { version, versionNum } = server.rows[0];
    process.stdout.write(
      `Auth storage PostgreSQL server_version=${version} server_version_num=${versionNum}\n`,
    );
    expect(Math.floor(versionNum / 10_000), 'Auth concurrency CI requires PostgreSQL 18').toBe(18);

    await admin.execute(sql`CREATE SCHEMA ${sql.identifier(schemaName)}`);
    schemaCreated = true;
    url.searchParams.set('options', `-c search_path=${schemaName} -c statement_timeout=5000`);

    // Capture the real owner clients to test their public transaction boundary.
    // No queries/transports are mocked. One-connection pools make backend PIDs
    // stable and prove contention occurs on separate PostgreSQL sessions.
    const createRestClient = dbClient.createRestClient;
    vi.spyOn(dbClient, 'createRestClient').mockImplementation((config) => {
      const client = createRestClient({ ...config, poolMax: 1 });
      clients.push(client);
      return client;
    });
    for (let index = 0; index < concurrency; index++) {
      stores.push(new DatabaseStorage(url.href));
    }
    await clients[0].execute(sql`
      CREATE TABLE rate_limits (
        key text PRIMARY KEY,
        value text NOT NULL,
        reset_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // A server-side gate pauses writes after the updater has read. Tests hold
    // its exclusive lock until every independent session is blocked. This
    // deterministically exposes stale reads without relying on timing/sleeps.
    await clients[0].execute(sql`
      CREATE FUNCTION gate_counter_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock_shared(hashtextextended(TG_TABLE_SCHEMA, 0));
        IF NEW.value = 'reject-write' THEN
          RAISE EXCEPTION 'transaction fixture write rejected';
        END IF;
        RETURN NEW;
      END $$
    `);
    await clients[0].execute(sql`
      CREATE TRIGGER gate_counter_write BEFORE INSERT ON rate_limits
      FOR EACH ROW EXECUTE FUNCTION gate_counter_write()
    `);
    backendPids = await Promise.all(
      clients.map(async (client) => {
        const result = await client.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        return result.rows[0].pid;
      }),
    );
    expect(new Set(backendPids).size).toBe(concurrency);
  }, 30_000);

  afterEach(() => resetStorage());

  afterAll(async () => {
    vi.restoreAllMocks();
    try {
      if (schemaCreated) {
        await admin.execute(sql`DROP SCHEMA ${sql.identifier(schemaName)} CASCADE`);
      }
    } finally {
      await dbClient.closeAllPools();
    }
  });

  async function contend<T>(
    operation: (storage: DatabaseStorage, index: number) => Promise<T>,
  ): Promise<T[]> {
    let pending: Promise<T[]> | undefined;
    try {
      await dbClient.withTransaction(admin, async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${schemaName}, 0))`);
        pending = Promise.all(stores.map(operation));
        // Attach a rejection handler while the gate is held; propagate below.
        void pending.catch(() => undefined);
        await vi.waitFor(
          async () => {
            const waiting = await tx.execute<{ count: number }>(sql`
            SELECT count(DISTINCT pid)::integer AS count FROM pg_locks
            WHERE NOT granted AND pid IN ${backendPids}
          `);
            expect(waiting.rows[0].count).toBe(concurrency);
          },
          { timeout: 4000, interval: 10 },
        );
      });
    } catch (error) {
      if (pending) await Promise.allSettled([pending]);
      throw error;
    }
    if (!pending) throw new Error('Concurrent operations did not start');
    return pending;
  }

  it.each([false, true])('retains every increment when the row exists: %s', async (exists) => {
    const key = `counter:${exists}`;
    if (exists) await stores[0].set(key, '10', 60);

    const values = await contend((storage) => storage.incr(key));

    expect(values.sort((a, b) => a - b)).toEqual(
      exists ? [11, 12, 13, 14, 15, 16, 17, 18] : [1, 2, 3, 4, 5, 6, 7, 8],
    );
    expect(await stores[0].get(key)).toBe(exists ? '18' : '8');
  });

  it('serializes arbitrary callback values, not only numeric increments', async () => {
    const key = "json:'quoted:🗝";
    await contend((storage, index) =>
      storage.atomicUpdate(key, (existing) => ({
        value: JSON.stringify([...(existing ? (JSON.parse(existing) as number[]) : []), index]),
        ttlSeconds: 60,
      })),
    );
    expect(JSON.parse((await stores[0].get(key)) ?? 'null').sort()).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it('resets an expired row once under contention', async () => {
    const key = 'expired-counter';
    await stores[0].set(key, '40', -1);
    expect(await stores[0].get(key)).toBeNull();
    const values = await contend((storage) => storage.incr(key));
    expect(values.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await stores[0].get(key)).toBe('8');
  });

  it('honors the callback TTL', async () => {
    const key = 'callback-ttl';
    await stores[0].atomicUpdate(key, () => ({ value: '9', ttlSeconds: -1 }));
    expect(await stores[0].get(key)).toBeNull();
    expect(await stores[1].incr(key)).toBe(1);
  });

  it.each([false, true])(
    'releases locks after a throwing callback, existing row: %s',
    async (exists) => {
      const key = `callback-error:${exists}`;
      if (exists) await stores[0].set(key, '7', 60);
      const error = new Error('transaction callback failed');
      const updater = vi.fn(() => {
        throw error;
      });
      await expect(stores[0].atomicUpdate(key, updater)).rejects.toBe(error);
      expect(updater).toHaveBeenCalledOnce();
      expect(await stores[0].get(key)).toBe(exists ? '7' : null);
      expect(await stores[1].incr(key)).toBe(exists ? 8 : 1);
    },
  );

  it('rolls back database write errors without retry and releases the key', async () => {
    const key = 'database-error';
    await stores[0].set(key, '7', 60);
    const updater = vi.fn(() => ({ value: 'reject-write', ttlSeconds: 60 }));
    await expect(stores[0].atomicUpdate(key, updater)).rejects.toThrow();
    expect(updater).toHaveBeenCalledOnce();
    expect(await stores[0].get(key)).toBe('7');
    expect(await stores[1].incr(key)).toBe(8);
  });

  it('keeps updates inside the owning transaction and rolls back with it', async () => {
    const key = 'outer-rollback';
    const error = new Error('abort owning transaction');
    await expect(
      dbClient.withTransaction(clients[0], async () => {
        expect(await stores[0].incr(key)).toBe(1);
        throw error;
      }),
    ).rejects.toBe(error);
    expect(await stores[0].get(key)).toBeNull();
    expect(await stores[1].incr(key)).toBe(1);
  });

  it('uses serialized sibling savepoints and recovers after a sibling rolls back', async () => {
    const key = 'savepoints';
    const error = new Error('transaction callback failed');
    await dbClient.withTransaction(clients[0], async (tx) => {
      const failed = stores[0].atomicUpdate(key, () => {
        throw error;
      });
      const good = stores[0].incr(key);
      await expect(failed).rejects.toBe(error);
      expect(await good).toBe(1);
      expect(await dbClient.withTransaction(tx, () => stores[0].incr(key))).toBe(2);
    });
    expect(await stores[1].get(key)).toBe('2');
  });

  it('checks expiry after waiting for the previous writer to commit', async () => {
    const key = 'expires-during-lock-wait';
    let pending: Promise<number> | undefined;
    try {
      await dbClient.withTransaction(clients[0], async (tx) => {
        await stores[0].atomicUpdate(key, () => ({ value: '50', ttlSeconds: 0.02 }));
        pending = stores[1].incr(key);
        void pending.catch(() => undefined);
        await vi.waitFor(
          async () => {
            const waiting = await tx.execute<{ count: number }>(sql`
            SELECT count(*)::integer AS count FROM pg_locks
            WHERE NOT granted AND pid = ${backendPids[1]}
          `);
            expect(waiting.rows[0].count).toBe(1);
          },
          { timeout: 4000, interval: 10 },
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(await pending).toBe(1);
    } finally {
      if (pending) await Promise.allSettled([pending]);
    }
  });

  it('allows unrelated keys to reach the database concurrently', async () => {
    const values = await contend((storage, index) => storage.incr(`independent:${index}`));
    expect(values).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
  });

  it.each([
    { initial: 0, allowed: 5 },
    { initial: 2, allowed: 3 },
  ])(
    'enforces the rate-limit threshold under contention from $initial attempts',
    async ({ initial, allowed }) => {
      const key = `rate-limit:${initial}`;
      const config = { maxAttempts: 5, windowMs: 60_000 };
      if (initial) {
        await stores[0].set(
          `rate_limit:${key}`,
          JSON.stringify({ count: initial, resetAt: Date.now() + 60_000 }),
          60,
        );
      }
      const results = await contend((storage) => {
        setStorage(storage);
        return checkRateLimit(key, config);
      });
      expect(results.filter((result) => result.allowed)).toHaveLength(allowed);
      expect(results.filter((result) => !result.allowed)).toHaveLength(8 - allowed);
      setStorage(stores[0]);
      expect(await getRateLimitStatus(key, config)).toMatchObject({ count: 5, remaining: 0 });
    },
  );

  it('counts every failed login and locks at the brute-force threshold', async () => {
    const email = 'concurrent@example.test';
    const config = { maxAttempts: 5, windowMs: 60_000, lockDurationMs: 120_000 };
    const before = Date.now();
    await contend((storage) => {
      setStorage(storage);
      return recordFailedAttempt(email, config);
    });
    setStorage(stores[0]);
    expect(await getFailedAttemptCount(email)).toBe(8);
    const status = await isAccountLocked(email, config);
    expect(status).toMatchObject({ locked: true, attemptsRemaining: 0 });
    expect(status.lockUntil).toBeGreaterThanOrEqual(before + 120_000);
  });
});
