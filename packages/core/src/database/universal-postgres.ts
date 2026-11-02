/**
 * Universal PostgreSQL Adapter for RevealUI admin
 *
 * Supports multiple PostgreSQL providers:
 * - Neon Database (https://neon.tech)
 * - Supabase (https://supabase.com)
 * - Vercel Postgres (https://vercel.com/storage/postgres)
 *
 * Remote providers use PostgreSQL URLs. Embedded PGlite requires explicit selection.
 *
 * WARNING: This module uses Node.js-specific database drivers.
 * Do NOT import in client-side code or edge runtime.
 */

import { getDatabaseConfig } from '@revealui/config/database';
import type { Field } from '@revealui/contracts/admin';
import { logger } from '../observability/logger.js';
import type { DatabaseAdapter, DatabaseResult, QueryableDatabaseAdapter } from '../types/index.js';
import { safeParseRevealDocuments } from './safe-parse.js';
import { getSSLConfig } from './ssl-config.js';

/** Borrowed from the shared pool's managed transaction; the owner controls its lifecycle. */
export interface SharedPostgresTransactionContext {
  connection: import('pg').PoolClient;
  transaction<T>(fn: (connection: import('pg').PoolClient) => Promise<T>): Promise<T>;
}

export interface UniversalPostgresAdapterConfig {
  /**
   * Connection string for the database
   * Examples:
   * - Neon: postgresql://user:pass@ep-xxx.us-east-1.aws.neon.tech/dbname?sslmode=require
   * - Supabase: postgresql://postgres:pass@db.xxx.supabase.co:5432/postgres
   * - Vercel: postgres://user:pass@host:5432/dbname
   */
  connectionString?: string;
  /**
   * Environment variable name for connection string
   * An explicit envVar is authoritative. Otherwise use the shared POSTGRES_URL/DATABASE_URL contract.
   */
  envVar?: string;
  /**
   * Force a specific provider (optional, auto-detected if not provided)
   */
  provider?: 'neon' | 'supabase' | 'pglite';
  /** Explicit local PGlite storage; omit for an isolated in-memory instance. Never deleted on close. */
  pgliteDataDir?: string;
  /**
   * Shared pg Pool instance. When provided, the adapter uses this pool
   * instead of creating its own. This eliminates dual-pool issues where
   * the CMS adapter and the Drizzle ORM client create separate connections
   * to the same database. Pass the same pool to both systems.
   */
  pool?: import('pg').Pool;
  /**
   * Async factory that returns a shared pg Pool. Called once during
   * initializeConnection. Use this instead of `pool` when the pool
   * source can't be imported at the top level (e.g., Turbopack async
   * module init issues in Next.js).
   */
  poolFactory?: () => Promise<import('pg').Pool | null>;
  /** Resolve the current managed transaction lazily, without importing its owner here. */
  transactionContext?: (
    pool: import('pg').Pool,
  ) => SharedPostgresTransactionContext | null | Promise<SharedPostgresTransactionContext | null>;
}

/**
 * Detects the PostgreSQL provider from connection string
 */
function detectProvider(connectionString: string): 'neon' | 'supabase' | 'generic' {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('Invalid PostgreSQL connection URL');
  }
  if (!(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname)) {
    throw new Error('Invalid PostgreSQL connection URL');
  }
  const host = url.hostname.toLowerCase();
  if (host === 'neon.tech' || host.endsWith('.neon.tech')) return 'neon';
  if (host === 'supabase.co' || host.endsWith('.supabase.co')) return 'supabase';
  return 'generic';
}

/**
 * Creates an owned PostgreSQL/PGlite adapter, or borrows an explicitly supplied PostgreSQL pool.
 */
export function universalPostgresAdapter(
  configuration: UniversalPostgresAdapterConfig = {},
): DatabaseAdapter {
  const config = { ...configuration };
  let queryFn: (queryString: string, values: unknown[]) => Promise<DatabaseResult>;
  let transactionFn: <T>(fn: (tx: QueryableDatabaseAdapter) => Promise<T>) => Promise<T>;
  if (config.provider !== undefined && !['neon', 'supabase', 'pglite'].includes(config.provider)) {
    throw new Error('Unsupported database provider; embedded storage requires explicit pglite');
  }
  if (
    config.provider === 'pglite' &&
    (config.connectionString !== undefined ||
      config.envVar !== undefined ||
      config.pool ||
      config.poolFactory)
  ) {
    throw new Error('PGlite cannot be combined with PostgreSQL connection options');
  }
  if (
    config.pgliteDataDir !== undefined &&
    (config.provider !== 'pglite' ||
      typeof config.pgliteDataDir !== 'string' ||
      !config.pgliteDataDir.trim())
  ) {
    throw new Error('PGlite data directory requires explicit pglite storage');
  }
  let provider: 'neon' | 'supabase' | 'pglite' | 'generic' = 'generic';
  let initialization: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let disconnected = false;
  let closeOwned: (() => Promise<void>) | undefined;
  let ownedClose: Promise<void> | undefined;
  const operations = new Set<Promise<unknown>>();
  const pendingCreations = new Set<Promise<void>>();
  const createdTables = new Set<string>();
  const tableErrors: unknown[] = [];

  function assertConnected(): void {
    if (disconnected) throw new Error('Database adapter is disconnected');
    if (tableErrors.length === 1) throw tableErrors[0];
    if (tableErrors.length > 1)
      throw new AggregateError(tableErrors, 'Database table creation failed');
  }

  function closeOwnedOnce(): Promise<void> {
    if (!ownedClose) ownedClose = Promise.resolve().then(() => closeOwned?.());
    return ownedClose;
  }

  function initializeOnce(): Promise<void> {
    if (!initialization) {
      initialization = Promise.resolve()
        .then(initializeConnection)
        .catch(async (error) => {
          try {
            await closeOwnedOnce();
          } catch (cleanup) {
            throw new AggregateError(
              [error, cleanup],
              'Database initialization and cleanup failed',
            );
          }
          throw error;
        });
    }
    return initialization;
  }

  function runOperation<T>(operation: () => Promise<T>): Promise<T> {
    try {
      assertConnected();
    } catch (error) {
      return Promise.reject(error);
    }
    const result = initializeOnce().then(operation);
    operations.add(result);
    void result.then(
      () => operations.delete(result),
      () => operations.delete(result),
    );
    return result;
  }

  async function flushTables(): Promise<void> {
    while (pendingCreations.size > 0) await Promise.all([...pendingCreations]);
    if (tableErrors.length === 1) throw tableErrors[0];
    if (tableErrors.length > 1)
      throw new AggregateError(tableErrors, 'Database table creation failed');
  }

  function queueTable(tableName: string, sql: string): void {
    const operation = runOperation(async () => {
      await queryFn(sql, []);
    });
    const observed = operation.then(
      () => {
        pendingCreations.delete(observed);
      },
      (error) => {
        createdTables.delete(tableName);
        tableErrors.push(error);
        pendingCreations.delete(observed);
        logger.error(
          'Database table creation failed',
          error instanceof Error ? error : new Error(String(error)),
        );
      },
    );
    pendingCreations.add(observed);
  }

  // Shared transaction builder for pg-library-backed providers (neon, supabase, generic).
  // Holds one pooled client across BEGIN/fn/COMMIT so every query inside `fn` sees the
  // same snapshot — required for read-after-write correctness.
  type PgClient = {
    query: (q: string, v?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
    release: () => void;
  };
  const buildPgTransactionFn = (
    pool: { connect: () => Promise<PgClient> },
    providerLabel: string,
  ): typeof transactionFn => {
    return async <T>(fn: (tx: QueryableDatabaseAdapter) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: QueryableDatabaseAdapter = {
          query: async (queryString: string, values: unknown[] = []) => {
            const result = await client.query(queryString, values);
            return {
              rows: safeParseRevealDocuments(result.rows),
              rowCount: result.rowCount || 0,
            };
          },
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          logger.error(
            `${providerLabel} transaction rollback failed after error`,
            rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr)),
          );
        }
        throw error;
      } finally {
        client.release();
      }
    };
  };

  const initializeConnection = async (): Promise<void> => {
    // Fast path: shared pool provided — skip all pool creation and provider detection.
    // The caller (typically revealui.config.ts) passes the same pg.Pool that the
    // Drizzle ORM client uses, eliminating the dual-connection-pool architecture.
    // Resolve shared pool from either direct `pool` or async `poolFactory`
    const sharedPool = config.pool ?? (config.poolFactory ? await config.poolFactory() : null);
    if (sharedPool) {
      provider = 'generic';
      queryFn = async (queryString: string, values: unknown[] = []) => {
        const context = await config.transactionContext?.(sharedPool);
        if (context) {
          const result = await context.connection.query(queryString, values);
          return {
            rows: safeParseRevealDocuments(result.rows),
            rowCount: result.rowCount || 0,
          };
        }
        const client = await sharedPool.connect();
        try {
          const result = await client.query(queryString, values);
          return {
            rows: safeParseRevealDocuments(result.rows),
            rowCount: result.rowCount || 0,
          };
        } finally {
          client.release();
        }
      };
      const pooledTransaction = buildPgTransactionFn(sharedPool, 'shared-pool');
      transactionFn = async (fn) => {
        const context = await config.transactionContext?.(sharedPool);
        if (!context) return pooledTransaction(fn);
        // The maintained owner serializes sibling savepoints and preserves the
        // outer transaction. Never commit or release its borrowed connection.
        return context.transaction((connection) =>
          fn({
            query: async (queryString: string, values: unknown[] = []) => {
              const result = await connection.query(queryString, values);
              return {
                rows: safeParseRevealDocuments(result.rows),
                rowCount: result.rowCount || 0,
              };
            },
          }),
        );
      };
      return;
    }

    if (config.provider === 'pglite') {
      provider = 'pglite';
      const { PGlite } = await import('@electric-sql/pglite');
      const db = new PGlite(config.pgliteDataDir);
      closeOwned = () => db.close();
      await db.waitReady;
      queryFn = async (queryString, values) => {
        const result = await db.query(queryString, values);
        return {
          rows: safeParseRevealDocuments(result.rows),
          rowCount: result.affectedRows ?? result.rows.length,
        };
      };
      transactionFn = (fn) =>
        db.transaction(async (transaction) =>
          fn({
            query: async (queryString, values = []) => {
              const result = await transaction.query(queryString, values);
              return {
                rows: safeParseRevealDocuments(result.rows),
                rowCount: result.affectedRows ?? result.rows.length,
              };
            },
          }),
        );
      return;
    }

    const connectionString =
      config.connectionString !== undefined
        ? config.connectionString
        : config.envVar !== undefined
          ? process.env[config.envVar]
          : getDatabaseConfig(process.env).url;
    if (!connectionString?.trim()) {
      throw new Error(
        'Database connection string not found. Set POSTGRES_URL or DATABASE_URL, or the explicit envVar.',
      );
    }
    const detected = detectProvider(connectionString);
    provider = config.provider ?? detected;
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString, ssl: getSSLConfig(connectionString) });
    closeOwned = () => pool.end();
    pool.on('error', (error: Error) => {
      logger.error('Unexpected error on owned database pool client', error);
    });
    queryFn = async (queryString, values) => {
      const client = await pool.connect();
      try {
        const result = await client.query(queryString, values);
        return {
          rows: safeParseRevealDocuments(result.rows),
          rowCount: result.rowCount ?? 0,
        };
      } finally {
        client.release();
      }
    };
    transactionFn = buildPgTransactionFn(pool, provider);
  };

  return {
    init: () => runOperation(() => Promise.resolve()),

    connect: () =>
      runOperation(async () => {
        await flushTables();
        await queryFn('SELECT 1', []);
      }),

    disconnect(): Promise<void> {
      if (closing) return closing;
      disconnected = true;
      closing = (async () => {
        await Promise.allSettled([...operations]);
        const failures: unknown[] = [];
        try {
          await flushTables();
        } catch (error) {
          failures.push(error);
        }
        try {
          await closeOwnedOnce();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'Database shutdown failed');
      })();
      return closing;
    },

    query: (queryString, values = []) =>
      runOperation(async () => {
        await flushTables();
        return queryFn(queryString, values);
      }),

    transaction: (fn) =>
      runOperation(async () => {
        await flushTables();
        return transactionFn(fn);
      }),

    // Create table schema for PGlite provider
    // For other providers, tables should be created via migrations
    createTable:
      config.provider === 'pglite'
        ? (tableName: string, fields: Field[]) => {
            assertConnected();

            // Skip if table was already created in this adapter
            if (createdTables.has(tableName)) {
              return;
            }

            // Mark as created to prevent duplicates in this adapter
            createdTables.add(tableName);

            // Build CREATE TABLE SQL statement
            const columns: string[] = [
              'id TEXT PRIMARY KEY', // TEXT to support both string IDs (rvl_*) and integer IDs
              'created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
              'updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
              '_status TEXT', // Draft/published status
              '_json JSONB', // Store complex field types (arrays, relationships with hasMany, etc.)
            ];

            // Add fields from collection definition
            // Skip reserved columns (id, created_at, updated_at) as they're already added
            const reservedColumns = ['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'];
            for (const field of fields) {
              if ('name' in field && field.name && !reservedColumns.includes(field.name)) {
                let columnType = 'TEXT';

                // Map field types to PostgreSQL types
                if ('type' in field) {
                  switch (field.type) {
                    case 'number':
                      columnType = 'NUMERIC';
                      break;
                    case 'checkbox':
                      columnType = 'BOOLEAN';
                      break;
                    case 'date':
                      columnType = 'TIMESTAMP';
                      break;
                    case 'json':
                    case 'richText':
                    case 'array':
                    case 'blocks':
                      columnType = 'JSONB';
                      break;
                    case 'relationship':
                      columnType = 'INTEGER'; // Foreign key
                      break;
                    default:
                      columnType = 'TEXT';
                  }
                }

                const required = 'required' in field && field.required ? 'NOT NULL' : '';
                columns.push(`"${field.name}" ${columnType} ${required}`.trim());
              }
            }

            const createTableSQL = `CREATE TABLE IF NOT EXISTS "${tableName}" (${columns.join(', ')})`;

            queueTable(tableName, createTableSQL);
          }
        : undefined,

    // Create global table schema for PGlite provider
    createGlobalTable:
      config.provider === 'pglite'
        ? (globalSlug: string, fields: Field[]) => {
            const tableName = `global_${globalSlug}`;
            assertConnected();

            // Skip if table was already created in this adapter
            if (createdTables.has(tableName)) {
              return;
            }

            // Mark as created to prevent duplicates in this adapter
            createdTables.add(tableName);

            // Build CREATE TABLE SQL statement for global
            const columns: string[] = [
              'id TEXT PRIMARY KEY', // TEXT to support both string IDs (rvl_*) and integer IDs
              'created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
              'updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
              '_status TEXT', // Draft/published status
              '_json JSONB', // Store complex field types (arrays, relationships with hasMany, etc.)
            ];

            // Add fields from global definition
            // Skip reserved columns (id, created_at, updated_at) as they're already added
            const reservedColumns = ['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'];
            for (const field of fields) {
              if ('name' in field && field.name && !reservedColumns.includes(field.name)) {
                let columnType = 'TEXT';

                // Map field types to PostgreSQL types
                if ('type' in field) {
                  switch (field.type) {
                    case 'number':
                      columnType = 'NUMERIC';
                      break;
                    case 'checkbox':
                      columnType = 'BOOLEAN';
                      break;
                    case 'date':
                      columnType = 'TIMESTAMP';
                      break;
                    case 'json':
                    case 'richText':
                    case 'array':
                    case 'blocks':
                      columnType = 'JSONB';
                      break;
                    default:
                      columnType = 'TEXT';
                  }
                }

                const required = 'required' in field && field.required ? 'NOT NULL' : '';
                columns.push(`"${field.name}" ${columnType} ${required}`.trim());
              }
            }

            const createTableSQL = `CREATE TABLE IF NOT EXISTS "${tableName}" (${columns.join(', ')})`;

            queueTable(tableName, createTableSQL);
          }
        : undefined,
  };
}

// Export as default for convenience
export default universalPostgresAdapter;
