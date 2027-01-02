/**
 * Database Storage
 *
 * Database backend using Drizzle ORM
 * Uses existing database infrastructure with no external cache dependency
 */

// Import config module (ESM)
// Config uses proxy for lazy loading, so import is safe - validation only happens on property access
import configModule from '@revealui/config';
import { createRestClient, type Database, withTransaction } from '@revealui/db/client';
import { rateLimits } from '@revealui/db/schema';
import { and, eq, gte } from 'drizzle-orm';
import type { Storage } from './interface.js';

export class DatabaseStorage implements Storage {
  private db: Database;

  constructor(connectionString?: string) {
    // Use centralized config, but allow override for testing
    // Type assertion needed because config is a Proxy and TypeScript may not infer types correctly
    const config = configModule as { database: { url: string } };
    const url =
      connectionString ||
      config.database?.url ||
      process.env.POSTGRES_URL ||
      process.env.DATABASE_URL ||
      '';

    if (!url) {
      throw new Error('Database connection string required for DatabaseStorage');
    }

    this.db = createRestClient({ connectionString: url });
  }

  async get(key: string): Promise<string | null> {
    // Filter expired entries at database level
    const now = new Date();
    const [result] = await this.db
      .select({ value: rateLimits.value })
      .from(rateLimits)
      .where(and(eq(rateLimits.key, key), gte(rateLimits.resetAt, now)))
      .limit(1);

    if (!result) {
      return null;
    }

    return result.value;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const resetAt = ttlSeconds
      ? new Date(Date.now() + ttlSeconds * 1000)
      : new Date(Date.now() + 24 * 60 * 60 * 1000); // Default 24 hours

    await this.db
      .insert(rateLimits)
      .values({
        key,
        value,
        resetAt,
      })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          value,
          resetAt,
          updatedAt: new Date(),
        },
      });
  }

  async del(key: string): Promise<void> {
    await this.db.delete(rateLimits).where(eq(rateLimits.key, key));
  }

  async incr(key: string): Promise<number> {
    let newValue = 1;
    await this.atomicUpdate(key, (existing) => {
      newValue = existing ? parseInt(existing, 10) + 1 : 1;
      return { value: String(newValue), ttlSeconds: 24 * 60 * 60 };
    });
    return newValue;
  }

  async exists(key: string): Promise<boolean> {
    const result = await this.get(key);
    return result !== null;
  }

  /**
   * Atomically read and update a value using a database transaction.
   */
  async atomicUpdate(
    key: string,
    updater: (existing: string | null) => { value: string; ttlSeconds: number },
  ): Promise<void> {
    await withTransaction(this.db, async (tx) => {
      const now = new Date();
      const [result] = await tx
        .select({ value: rateLimits.value })
        .from(rateLimits)
        .where(and(eq(rateLimits.key, key), gte(rateLimits.resetAt, now)))
        .limit(1);
      const { value, ttlSeconds } = updater(result?.value ?? null);
      const resetAt = new Date(Date.now() + ttlSeconds * 1000);
      await tx
        .insert(rateLimits)
        .values({ key, value, resetAt })
        .onConflictDoUpdate({
          target: rateLimits.key,
          set: { value, resetAt, updatedAt: new Date() },
        });
    });
  }
}
