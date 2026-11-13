/**
 * Storage Factory
 *
 * Selects storage backend based on configuration.
 * Priority: Database > In-Memory
 *
 * Architecture Decision (2026-03-11):
 * Production deployments use DatabaseStorage backed by NeonDB (PostgreSQL).
 * Ordinary Neon queries use HTTP. Atomic counter updates use the maintained
 * PostgreSQL transaction owner and a per-key lock. State persists across
 * Vercel cold starts because it lives in PostgreSQL, not process memory.
 *
 * In-memory storage is ONLY used in development (throws in production if
 * DATABASE_URL is missing).
 */

import config from '@revealui/config';
import { logger } from '@revealui/core/observability/logger';
import { DatabaseStorage } from './database.js';
import { InMemoryStorage } from './in-memory.js';
import type { Storage } from './interface.js';

let globalStorage: Storage | null = null;

/**
 * Get or create storage instance
 */
export function getStorage(): Storage {
  if (globalStorage) {
    return globalStorage;
  }

  // Priority: Database > In-Memory
  // Try config first (may throw ConfigValidationError if unrelated env vars are missing),
  // then fall back to process.env so Vercel deployments with a valid DATABASE_URL
  // don't silently degrade to per-instance InMemoryStorage.
  let dbUrl: string | undefined;
  try {
    const configUrl = config?.database?.url;
    if (typeof configUrl === 'string' && configUrl) {
      dbUrl = configUrl;
    }
  } catch {
    // Config validation failed  -  try process.env fallback below
  }
  dbUrl = dbUrl || process.env.POSTGRES_URL || process.env.DATABASE_URL;

  if (dbUrl) {
    try {
      globalStorage = new DatabaseStorage(dbUrl);
      return globalStorage;
    } catch (error) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          `Rate limiting requires database storage in production. DatabaseStorage failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      logger.warn('Failed to create DatabaseStorage, falling back to InMemoryStorage', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Rate limiting requires DATABASE_URL or POSTGRES_URL in production. In-memory storage is not safe for distributed deployments.',
    );
  }

  // Fallback to in-memory (development only)
  globalStorage = new InMemoryStorage();
  return globalStorage;
}

/**
 * Create a new storage instance (for testing)
 */
export function createStorage(): Storage {
  // Use centralized config for database URL
  try {
    if (config?.database?.url) {
      try {
        return new DatabaseStorage();
      } catch {
        // Fall through to in-memory
      }
    }
  } catch {
    // Config validation failed  -  fall through to in-memory
  }

  return new InMemoryStorage();
}

/**
 * Reset global storage (for testing)
 */
export function resetStorage(): void {
  globalStorage = null;
}

/**
 * Override the global storage instance (for testing).
 *
 * Lets a test pin a specific backend — e.g. {@link InMemoryStorage} — so the
 * rate-limit/brute-force logic runs against the chosen backend. PostgreSQL
 * concurrency tests pin independent DatabaseStorage instances through this seam.
 * Pair with {@link resetStorage} in teardown so later code re-derives the backend.
 */
export function setStorage(storage: Storage): void {
  globalStorage = storage;
}

export { DatabaseStorage } from './database.js';
// Export storage implementations
export { InMemoryStorage } from './in-memory.js';
export type { Storage } from './interface.js';
