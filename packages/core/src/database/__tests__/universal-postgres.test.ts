/**
 * Tests for Universal PostgreSQL Adapter
 *
 * Mocks pg and @electric-sql/pglite to avoid real database connections.
 * Tests provider detection, connection initialization, query execution,
 * table creation, health checks, and error handling.
 */

import type { Field } from '@revealui/contracts/admin';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mock pg ---

const mockClient = {
  query: vi.fn(),
  release: vi.fn(),
};

const mockPool = {
  connect: vi.fn().mockResolvedValue(mockClient),
  end: vi.fn(),
  on: vi.fn(),
};

vi.mock('pg', () => ({
  Pool: class MockPool {
    connectionString: string | undefined;
    ssl: unknown;
    constructor(opts: Record<string, unknown>) {
      this.connectionString = opts.connectionString as string | undefined;
      this.ssl = opts.ssl;
      // Copy config to the shared mock so tests can inspect it
      Object.assign(mockPool, { _opts: opts });
    }
    connect = mockPool.connect;
    end = mockPool.end;
    on = mockPool.on;
  },
}));

// --- Mock PGlite ---

const mockPGliteQuery = vi.fn();
const mockPGliteClose = vi.fn();
const mockPGliteConstructor = vi.fn();
const mockPGliteReady = vi.fn();

vi.mock('@electric-sql/pglite', () => ({
  PGlite: class MockPGlite {
    constructor(dataDir?: string) {
      mockPGliteConstructor(dataDir);
    }
    query = mockPGliteQuery;
    close = mockPGliteClose;
    waitReady = mockPGliteReady();
  },
}));

// --- Mock internal modules ---

vi.mock('../../observability/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock ssl-config re-export to avoid cross-package resolution in worktrees
vi.mock('../ssl-config', () => ({
  getSSLConfig: (connectionString: string) => {
    try {
      const url = new URL(connectionString);
      const sslmode = url.searchParams.get('sslmode');
      if (!sslmode || sslmode === 'disable') return false;
      return { rejectUnauthorized: true };
    } catch {
      return false;
    }
  },
  validateSSLConfig: () => true,
}));

import {
  type SharedPostgresTransactionContext,
  universalPostgresAdapter,
} from '../universal-postgres.js';

// ============================================================================
// Helper
// ============================================================================

function makeRows(...ids: Array<string | number>): Record<string, unknown>[] {
  return ids.map((id) => ({ id, title: `row-${id}` }));
}

// ============================================================================
// Tests
// ============================================================================

describe('universalPostgresAdapter', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Snapshot environment
    for (const key of [
      'DATABASE_URL',
      'POSTGRES_URL',
      'SUPABASE_DATABASE_URI',
      'ELECTRIC_ENV',
      'VITEST_WORKER_ID',
      'DATABASE_SSL_REJECT_UNAUTHORIZED',
      'NODE_ENV',
    ]) {
      savedEnv[key] = process.env[key];
    }

    // Clear env vars that the adapter checks
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    delete process.env.SUPABASE_DATABASE_URI;
    delete process.env.ELECTRIC_ENV;

    // Reset mocks
    vi.clearAllMocks();
    mockClient.query.mockReset();
    mockClient.release.mockReset();
    mockPool.connect.mockReset().mockResolvedValue(mockClient);
    mockPool.end.mockReset().mockResolvedValue(undefined);
    mockPGliteQuery.mockReset();
    mockPGliteClose.mockReset().mockResolvedValue(undefined);
    mockPGliteConstructor.mockClear();
    mockPGliteReady.mockReset().mockResolvedValue(undefined);

    // Clear PGlite global state
  });

  afterEach(() => {
    // Restore environment
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  });

  // ==========================================================================
  // Shared managed transaction ownership
  // ==========================================================================

  describe('shared managed transaction context', () => {
    function scopedFixture() {
      const borrowed = { query: vi.fn(), release: vi.fn() };
      const delegated = vi.fn();
      const context: SharedPostgresTransactionContext = {
        connection: borrowed as unknown as SharedPostgresTransactionContext['connection'],
        transaction<T>(
          fn: (connection: SharedPostgresTransactionContext['connection']) => Promise<T>,
        ): Promise<T> {
          delegated(fn);
          return fn(context.connection);
        },
      };
      const pool = mockPool as unknown as NonNullable<
        Parameters<typeof universalPostgresAdapter>[0]
      >['pool'];
      return { borrowed, context, pool, delegated };
    }

    it('borrows the current lease and returns to pooled queries after that scope ends', async () => {
      const { borrowed, context, pool } = scopedFixture();
      borrowed.query.mockResolvedValue({ rows: [{ id: 'scoped' }, {}], rowCount: 2 });
      mockClient.query.mockResolvedValue({ rows: [{ id: 'outside' }], rowCount: 1 });
      const transactionContext = vi.fn().mockResolvedValueOnce(context).mockResolvedValueOnce(null);
      const poolFactory = vi.fn().mockResolvedValue(pool);
      const adapter = universalPostgresAdapter({ poolFactory, transactionContext });
      expect(await adapter.query('SELECT scoped WHERE id = $1', ['scoped'])).toEqual({
        rows: [{ id: 'scoped' }],
        rowCount: 2,
      });
      expect(mockPool.connect).not.toHaveBeenCalled();
      expect(borrowed.release).not.toHaveBeenCalled();
      expect(await adapter.query('SELECT outside')).toEqual({
        rows: [{ id: 'outside' }],
        rowCount: 1,
      });
      expect(poolFactory).toHaveBeenCalledTimes(1);
      expect(transactionContext).toHaveBeenCalledTimes(2);
      expect(transactionContext).toHaveBeenLastCalledWith(pool);
      expect(mockPool.connect).toHaveBeenCalledTimes(1);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('delegates nested transactions to the owning savepoint scope without committing or releasing it', async () => {
      const { borrowed, context, pool, delegated } = scopedFixture();
      borrowed.query.mockResolvedValue({ rows: [{ id: 'nested' }, null], rowCount: 2 });
      const adapter = universalPostgresAdapter({ pool, transactionContext: () => context });
      if (!adapter.transaction) throw new Error('Expected maintained transaction support');
      expect(await adapter.transaction((tx) => tx.query('UPDATE scoped RETURNING id'))).toEqual({
        rows: [{ id: 'nested' }],
        rowCount: 2,
      });
      expect(delegated).toHaveBeenCalledTimes(1);
      expect(borrowed.query).toHaveBeenCalledExactlyOnceWith('UPDATE scoped RETURNING id', []);
      expect(mockPool.connect).not.toHaveBeenCalled();
      expect(borrowed.release).not.toHaveBeenCalled();
    });

    it('propagates nested failure to the owning transaction without controlling its connection', async () => {
      const { borrowed, context, pool, delegated } = scopedFixture();
      const failure = new Error('Synthetic nested query failure');
      borrowed.query.mockRejectedValue(failure);
      const adapter = universalPostgresAdapter({ pool, transactionContext: async () => context });
      if (!adapter.transaction) throw new Error('Expected maintained transaction support');
      await expect(adapter.transaction((tx) => tx.query('UPDATE fails'))).rejects.toBe(failure);
      expect(delegated).toHaveBeenCalledTimes(1);
      expect(borrowed.query).toHaveBeenCalledExactlyOnceWith('UPDATE fails', []);
      expect(mockPool.connect).not.toHaveBeenCalled();
      expect(borrowed.release).not.toHaveBeenCalled();
    });

    it('retains ordinary shared-pool transaction ownership outside managed context', async () => {
      const { pool } = scopedFixture();
      mockClient.query.mockResolvedValue({ rows: [{ id: 'ordinary' }], rowCount: 1 });
      const adapter = universalPostgresAdapter({ pool, transactionContext: () => null });
      if (!adapter.transaction) throw new Error('Expected maintained transaction support');
      await adapter.transaction((tx) => tx.query('UPDATE ordinary'));
      expect(mockClient.query.mock.calls.map(([query]) => query)).toEqual([
        'BEGIN',
        'UPDATE ordinary',
        'COMMIT',
      ]);
      expect(mockPool.connect).toHaveBeenCalledTimes(1);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });
  });

  // ==========================================================================
  // Provider detection (tested indirectly through adapter initialization)
  // ==========================================================================

  describe('provider detection', () => {
    it('captures database configuration before lazy initialization', async () => {
      const config = { connectionString: 'postgresql://localhost/original' };
      const adapter = universalPostgresAdapter(config);
      config.connectionString = 'postgresql://localhost/substituted';
      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.connect();
      expect(
        (mockPool as typeof mockPool & { _opts: { connectionString: string } })._opts
          .connectionString,
      ).toBe('postgresql://localhost/original');
      await adapter.disconnect();
    });

    it('initializes a borrowed factory once across concurrent operations', async () => {
      const poolFactory = vi.fn().mockResolvedValue(mockPool);
      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({ poolFactory });
      await Promise.all([adapter.connect(), adapter.query('SELECT 1')]);
      expect(poolFactory).toHaveBeenCalledOnce();
      await adapter.disconnect();
      expect(mockPool.end).not.toHaveBeenCalled();
    });

    it('drains an admitted query before closing its owned pool', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({ connectionString: 'postgresql://localhost/db' });
      await adapter.connect();
      let finishQuery: (result: { rows: unknown[]; rowCount: number }) => void = () => {
        throw new Error('query did not start');
      };
      mockClient.query.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishQuery = resolve;
          }),
      );
      const query = adapter.query('SELECT 2');
      await vi.waitFor(() => expect(mockClient.query).toHaveBeenCalledWith('SELECT 2', []));
      const closing = adapter.disconnect();
      expect(mockPool.end).not.toHaveBeenCalled();
      finishQuery({ rows: [{ value: 2 }], rowCount: 1 });
      await query;
      await closing;
      expect(mockPool.end).toHaveBeenCalledOnce();
    });

    it('retains an owned close failure and never reopens the adapter', async () => {
      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
      mockPool.end.mockRejectedValue(new Error('close failed'));
      const adapter = universalPostgresAdapter({ connectionString: 'postgresql://localhost/db' });
      await adapter.connect();
      await expect(adapter.disconnect()).rejects.toThrow('close failed');
      await expect(adapter.disconnect()).rejects.toThrow('close failed');
      expect(mockPool.end).toHaveBeenCalledOnce();
      await expect(adapter.connect()).rejects.toThrow('disconnected');
    });

    it.each([
      'postgresql://electric:password@localhost/database',
      'postgresql://user:password@localhost/electric',
      'postgresql://user:password@localhost/database?application_name=electric',
    ])('keeps remote URLs on PostgreSQL: %s', async (connectionString) => {
      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({ connectionString });
      await adapter.connect();
      expect(mockPool.connect).toHaveBeenCalledOnce();
      expect(mockPGliteQuery).not.toHaveBeenCalled();
      await adapter.disconnect();
    });

    it('closes an owned pool once and rejects use after disconnect', async () => {
      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({ connectionString: 'postgresql://localhost/db' });
      await adapter.connect();
      await Promise.all([adapter.disconnect(), adapter.disconnect()]);
      expect(mockPool.end).toHaveBeenCalledOnce();
      await expect(adapter.query('SELECT 1')).rejects.toThrow('disconnected');
    });

    it('does not close a borrowed pool', async () => {
      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({
        pool: mockPool as unknown as import('pg').Pool,
      });
      await adapter.connect();
      await adapter.disconnect();
      expect(mockPool.end).not.toHaveBeenCalled();
    });
    it('should detect Neon from connection string', async () => {
      const adapter = universalPostgresAdapter({
        connectionString:
          'postgresql://user:pass@ep-xxx.us-east-1.aws.neon.tech/dbname?sslmode=require',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      // Neon uses pg Pool, so connect should have been called
      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('should detect Supabase from connection string (session pooling)', async () => {
      const adapter = universalPostgresAdapter({
        connectionString:
          'postgresql://postgres:pass@db.xxx.supabase.co:5432/postgres?sslmode=require',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('should detect Supabase transaction pooling (port 6543)', async () => {
      const adapter = universalPostgresAdapter({
        connectionString:
          'postgresql://postgres:pass@db.xxx.supabase.co:6543/postgres?sslmode=require',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('requires explicit PGlite selection', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      // PGlite query is used for health check, not pg Pool
      expect(mockPool.connect).not.toHaveBeenCalled();
      expect(mockPGliteQuery).toHaveBeenCalledWith('SELECT 1', []);
    });

    it('should fall back to generic for unknown connection strings', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@my-custom-host.com:5432/mydb',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('should respect explicit provider override', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@my-host.com/db',
        provider: 'neon',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Connection string resolution
  // ==========================================================================

  describe('connection string resolution', () => {
    it('should throw if no connection string is available', async () => {
      const adapter = universalPostgresAdapter({});

      await expect(adapter.connect()).rejects.toThrow('Database connection string not found');
    });

    it('should use explicit connectionString from config', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('should read DATABASE_URL from environment', async () => {
      process.env.DATABASE_URL = 'postgresql://user:pass@localhost/envdb';

      const adapter = universalPostgresAdapter({});

      mockClient.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('should read POSTGRES_URL from environment', async () => {
      process.env.POSTGRES_URL = 'postgresql://user:pass@localhost/postgresdb';

      const adapter = universalPostgresAdapter({});

      mockClient.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('does not silently consult retired database environment aliases', async () => {
      process.env.SUPABASE_DATABASE_URI = 'postgresql://user@legacy.example/database';
      const adapter = universalPostgresAdapter({});
      await expect(adapter.connect()).rejects.toThrow('Database connection string not found');
      expect(mockPool.connect).not.toHaveBeenCalled();
    });

    it('does not fall through from an absent explicit envVar to ambient aliases', async () => {
      process.env.POSTGRES_URL = 'postgresql://localhost/unrelated';
      const adapter = universalPostgresAdapter({ envVar: 'MISSING_EXPLICIT_DATABASE_URL' });
      await expect(adapter.connect()).rejects.toThrow('explicit envVar');
      expect(mockPool.connect).not.toHaveBeenCalled();
    });

    it('should use custom envVar when specified', async () => {
      process.env.MY_CUSTOM_DB_URL = 'postgresql://user:pass@localhost/custom';

      const adapter = universalPostgresAdapter({ envVar: 'MY_CUSTOM_DB_URL' });

      mockClient.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      await adapter.connect();

      expect(mockPool.connect).toHaveBeenCalled();

      delete process.env.MY_CUSTOM_DB_URL;
    });
  });

  // ==========================================================================
  // Initialization (init / connect)
  // ==========================================================================

  describe('initialization', () => {
    it('should only initialize once on repeated connect() calls', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.connect();
      await adapter.connect();

      // SELECT 1 health check runs each time, but the Pool is only created once.
      // The mock Pool constructor is module-scoped so we check connect calls.
      expect(mockClient.query).toHaveBeenCalledWith('SELECT 1', []);
    });

    it('should initialize via init() without running health check', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      await adapter.init?.();

      // init() should not run SELECT 1 health check
      expect(mockClient.query).not.toHaveBeenCalled();
    });

    it('should not re-initialize when init() then connect() are called', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();
      await adapter.connect();

      // Health check from connect()
      expect(mockClient.query).toHaveBeenCalledTimes(1);
      expect(mockClient.query).toHaveBeenCalledWith('SELECT 1', []);
    });
  });

  // ==========================================================================
  // Health check (connect runs SELECT 1)
  // ==========================================================================

  describe('health check', () => {
    it('should execute SELECT 1 on connect', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      expect(mockClient.query).toHaveBeenCalledWith('SELECT 1', []);
    });

    it('should throw when health check fails', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockPool.connect.mockRejectedValueOnce(new Error('Connection refused'));

      await expect(adapter.connect()).rejects.toThrow('Connection refused');
    });

    it('should throw when SELECT 1 query fails', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockRejectedValueOnce(new Error('Query timeout'));

      await expect(adapter.connect()).rejects.toThrow('Query timeout');
    });

    it('should release client after health check even on failure', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockRejectedValueOnce(new Error('Query error'));

      await expect(adapter.connect()).rejects.toThrow();

      // Client.release() is in the finally block
      expect(mockClient.release).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // Query execution
  // ==========================================================================

  describe('query execution', () => {
    it('should execute a query and return parsed rows', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      const rows = makeRows('1', '2', '3');
      mockClient.query.mockResolvedValue({ rows, rowCount: 3 });

      const result = await adapter.query('SELECT * FROM posts', []);

      expect(result.rows).toHaveLength(3);
      expect(result.rowCount).toBe(3);
    });

    it('should auto-initialize on first query if not yet connected', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      const rows = makeRows('1');
      mockClient.query.mockResolvedValue({ rows, rowCount: 1 });

      // Call query directly without connect()
      const result = await adapter.query('SELECT * FROM posts WHERE id = $1', ['1']);

      expect(result.rows).toHaveLength(1);
      expect(mockPool.connect).toHaveBeenCalled();
    });

    it('should pass values to parameterized queries', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      const rows = makeRows('42');
      mockClient.query.mockResolvedValue({ rows, rowCount: 1 });

      await adapter.query('SELECT * FROM posts WHERE id = $1 AND status = $2', ['42', 'published']);

      expect(mockClient.query).toHaveBeenCalledWith(
        'SELECT * FROM posts WHERE id = $1 AND status = $2',
        ['42', 'published'],
      );
    });

    it('should release the client after query execution', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValue({ rows: makeRows('1'), rowCount: 1 });

      await adapter.query('SELECT 1', []);

      expect(mockClient.release).toHaveBeenCalled();
    });

    it('should release the client even when query fails', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockRejectedValue(new Error('Syntax error'));

      await expect(adapter.query('BAD SQL', [])).rejects.toThrow('Syntax error');

      expect(mockClient.release).toHaveBeenCalled();
    });

    it('should default rowCount to 0 when null', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValue({ rows: [], rowCount: null });

      const result = await adapter.query('DELETE FROM posts', []);

      expect(result.rowCount).toBe(0);
    });

    it('should filter out rows without id via safeParseRevealDocuments', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      // Mix valid and invalid rows
      const rows = [
        { id: '1', title: 'valid' },
        { title: 'missing-id' }, // no id
        { id: 2, title: 'numeric-id' },
        null, // null row
      ];
      mockClient.query.mockResolvedValue({ rows, rowCount: 4 });

      const result = await adapter.query('SELECT * FROM posts', []);

      // safeParseRevealDocuments filters out rows without id and null rows
      expect(result.rows).toHaveLength(2);
    });
  });

  // ==========================================================================
  // Error handling
  // ==========================================================================

  describe('error handling', () => {
    it('should propagate connection errors from pool.connect()', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockPool.connect.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(adapter.query('SELECT 1', [])).rejects.toThrow('ECONNREFUSED');
    });

    it('should propagate query errors', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockRejectedValue(new Error('relation "posts" does not exist'));

      await expect(adapter.query('SELECT * FROM posts', [])).rejects.toThrow(
        'relation "posts" does not exist',
      );
    });

    it('should throw descriptive error when no connection string found', async () => {
      const adapter = universalPostgresAdapter({});

      await expect(adapter.connect()).rejects.toThrow('Database connection string not found');
    });
  });

  // ==========================================================================
  // Disconnect
  // ==========================================================================

  describe('disconnect', () => {
    it('should resolve without errors', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.connect();
      await expect(adapter.disconnect()).resolves.toBeUndefined();
    });
  });

  // ==========================================================================
  // Explicit PGlite provider
  // ==========================================================================

  describe('explicit PGlite provider', () => {
    it('should initialize PGlite without a connection string', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [{ '?column?': 1 }], rowCount: 1 });

      await adapter.connect();

      expect(mockPGliteQuery).toHaveBeenCalledWith('SELECT 1', []);
      expect(mockPool.connect).not.toHaveBeenCalled();
    });

    it('should execute queries through PGlite', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      const rows = makeRows('pglite-1');
      mockPGliteQuery.mockResolvedValue({ rows, rowCount: 1 });

      const result = await adapter.query('SELECT * FROM test', []);

      expect(result.rows).toHaveLength(1);
    });

    it('initializes separate embedded instances for separate adapters', async () => {
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const first = universalPostgresAdapter({ provider: 'pglite' });
      const second = universalPostgresAdapter({ provider: 'pglite' });
      await first.connect();
      await second.connect();
      expect(mockPGliteConstructor).toHaveBeenCalledTimes(2);
      await Promise.all([first.disconnect(), second.disconnect()]);
      expect(mockPGliteClose).toHaveBeenCalledTimes(2);
    });
  });

  // ==========================================================================
  // Table creation (electric provider only)
  // ==========================================================================

  describe('createTable (PGlite provider)', () => {
    it('should have createTable defined for PGlite provider', () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      expect(adapter.createTable).toBeDefined();
    });

    it('should not have createTable for remote providers with connectionString', () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      expect(adapter.createTable).toBeUndefined();
    });

    it('should create table with basic fields', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [
        { name: 'title', type: 'text' },
        { name: 'content', type: 'richText' },
        { name: 'views', type: 'number' },
        { name: 'published', type: 'checkbox' },
        { name: 'createdAt', type: 'date' },
      ];

      adapter.createTable?.('posts', fields);

      // Trigger pending creations by querying
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.query('SELECT 1', []);

      // One call is the CREATE TABLE, one is the SELECT 1
      const createCall = mockPGliteQuery.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('CREATE TABLE'),
      );

      expect(createCall).toBeDefined();
      const sql = createCall?.[0] as string;
      expect(sql).toContain('"posts"');
      expect(sql).toContain('"title" TEXT');
      expect(sql).toContain('"content" JSONB');
      expect(sql).toContain('"views" NUMERIC');
      expect(sql).toContain('"published" BOOLEAN');
      // createdAt is reserved and should be skipped
      expect(sql).not.toContain('"createdAt"');
    });

    it('should include NOT NULL for required fields', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [
        { name: 'title', type: 'text', required: true },
        { name: 'slug', type: 'text' },
      ];

      adapter.createTable?.('pages', fields);

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.query('SELECT 1', []);

      const createCall = mockPGliteQuery.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('CREATE TABLE'),
      );

      const sql = createCall?.[0] as string;
      expect(sql).toContain('"title" TEXT NOT NULL');
      expect(sql).toContain('"slug" TEXT');
      expect(sql).not.toContain('"slug" TEXT NOT NULL');
    });

    it('should map field types to correct PostgreSQL types', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [
        { name: 'tags', type: 'json' },
        { name: 'blocks_field', type: 'blocks', blocks: [] },
        { name: 'items', type: 'array', fields: [] },
        { name: 'author', type: 'relationship', relationTo: 'users' },
        { name: 'published_at', type: 'date' },
      ];

      adapter.createTable?.('articles', fields);

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.query('SELECT 1', []);

      const createCall = mockPGliteQuery.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('CREATE TABLE'),
      );

      const sql = createCall?.[0] as string;
      expect(sql).toContain('"tags" JSONB');
      expect(sql).toContain('"blocks_field" JSONB');
      expect(sql).toContain('"items" JSONB');
      expect(sql).toContain('"author" INTEGER');
      expect(sql).toContain('"published_at" TIMESTAMP');
    });

    it('should skip reserved columns (id, created_at, updated_at)', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [
        { name: 'id', type: 'text' },
        { name: 'created_at', type: 'date' },
        { name: 'updated_at', type: 'date' },
        { name: 'title', type: 'text' },
      ];

      adapter.createTable?.('test_table', fields);

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.query('SELECT 1', []);

      const createCall = mockPGliteQuery.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('CREATE TABLE'),
      );

      const sql = createCall?.[0] as string;
      expect(sql).toContain('"title" TEXT');
      // These are part of the default columns, not duplicated from fields
      expect(sql).toContain('id TEXT PRIMARY KEY');
      expect(sql).toContain('created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
      expect(sql).toContain('updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
    });

    it('should not create the same table twice for the same worker', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [{ name: 'title', type: 'text' }];

      adapter.createTable?.('dedup_test', fields);
      adapter.createTable?.('dedup_test', fields); // duplicate

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.query('SELECT 1', []);

      const createCalls = mockPGliteQuery.mock.calls.filter(
        (call) =>
          typeof call[0] === 'string' &&
          call[0].includes('CREATE TABLE') &&
          call[0].includes('dedup_test'),
      );

      expect(createCalls).toHaveLength(1);
    });
  });

  // ==========================================================================
  // createGlobalTable (PGlite provider)
  // ==========================================================================

  describe('createGlobalTable (PGlite provider)', () => {
    it('should have createGlobalTable defined for PGlite provider', () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      expect(adapter.createGlobalTable).toBeDefined();
    });

    it('should prefix table name with global_', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [{ name: 'site_name', type: 'text' }];

      adapter.createGlobalTable?.('settings', fields);

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      await adapter.query('SELECT 1', []);

      const createCall = mockPGliteQuery.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].includes('CREATE TABLE'),
      );

      const sql = createCall?.[0] as string;
      expect(sql).toContain('"global_settings"');
    });

    it('should not have createGlobalTable for remote providers', () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      expect(adapter.createGlobalTable).toBeUndefined();
    });
  });

  describe('embedded resource ownership', () => {
    it('closes a failed PGlite initialization exactly once', async () => {
      mockPGliteReady.mockRejectedValueOnce(new Error('embedded startup failed'));
      const adapter = universalPostgresAdapter({ provider: 'pglite' });
      await expect(adapter.connect()).rejects.toThrow('embedded startup failed');
      expect(mockPGliteClose).toHaveBeenCalledOnce();
      await adapter.disconnect();
      expect(mockPGliteClose).toHaveBeenCalledOnce();
    });

    it('keeps cleanup ownership while an admitted factory initialization is pending', async () => {
      let resolvePool: (pool: import('pg').Pool) => void = () => {
        throw new Error('factory did not start');
      };
      const poolFactory = vi.fn(
        () =>
          new Promise<import('pg').Pool>((resolve) => {
            resolvePool = resolve;
          }),
      );
      const adapter = universalPostgresAdapter({ poolFactory });
      const initialization = adapter.init?.();
      await vi.waitFor(() => expect(poolFactory).toHaveBeenCalledOnce());
      const closing = adapter.disconnect();
      await expect(adapter.query('SELECT 1')).rejects.toThrow('disconnected');
      resolvePool(mockPool as unknown as import('pg').Pool);
      await initialization;
      await closing;
      expect(mockPool.end).not.toHaveBeenCalled();
    });

    it('queues collection DDL before initialization and observes it before reads', async () => {
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({ provider: 'pglite' });
      adapter.createTable?.('before_init', []);
      await adapter.query('SELECT 2');
      expect(mockPGliteQuery.mock.calls.map((call) => call[0])).toEqual([
        expect.stringContaining('CREATE TABLE IF NOT EXISTS "before_init"'),
        'SELECT 2',
      ]);
      await adapter.disconnect();
    });

    it('closes PGlite once and rejects operations after disconnect', async () => {
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({ provider: 'pglite' });
      await Promise.all([adapter.init?.(), adapter.connect()]);
      expect(mockPGliteConstructor).toHaveBeenCalledOnce();
      await Promise.all([adapter.disconnect(), adapter.disconnect()]);
      expect(mockPGliteClose).toHaveBeenCalledOnce();
      await expect(adapter.query('SELECT 1')).rejects.toThrow('disconnected');
    });

    it('allows explicit local storage without touching ambient production configuration', async () => {
      process.env.POSTGRES_URL = 'postgresql://user@neon.example/production';
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const adapter = universalPostgresAdapter({
        provider: 'pglite',
        pgliteDataDir: '/synthetic/database',
      });
      await adapter.connect();
      expect(mockPGliteConstructor).toHaveBeenCalledWith('/synthetic/database');
      expect(mockPool.connect).not.toHaveBeenCalled();
      await adapter.disconnect();
    });

    it('rejects ambiguous embedded and remote options before opening a resource', () => {
      for (const options of [
        { connectionString: 'postgresql://localhost/db' },
        { envVar: 'POSTGRES_URL' },
        { pool: mockPool as unknown as import('pg').Pool },
        { poolFactory: async () => mockPool as unknown as import('pg').Pool },
      ]) {
        expect(() => universalPostgresAdapter({ provider: 'pglite', ...options })).toThrow(
          'cannot be combined',
        );
      }
      expect(mockPool.connect).not.toHaveBeenCalled();
      expect(mockPGliteConstructor).not.toHaveBeenCalled();
    });

    it('rejects the retired electric selector rather than treating it as PostgreSQL', () => {
      expect(() => universalPostgresAdapter({ provider: 'electric' as never })).toThrow(
        'Unsupported database provider',
      );
    });

    it('keeps separate embedded table queues even when an unrelated adapter has failed DDL', async () => {
      const first = universalPostgresAdapter({ provider: 'pglite' });
      const second = universalPostgresAdapter({ provider: 'pglite' });
      mockPGliteQuery.mockImplementation(async (query: string) => {
        if (query.includes('CREATE TABLE')) throw new Error('first schema failed');
        return { rows: [], rowCount: 0 };
      });
      first.createTable?.('first', []);
      await expect(first.query('SELECT 1')).rejects.toThrow('first schema failed');
      expect(() => first.createTable?.('retry_after_failure', [])).toThrow('first schema failed');
      expect(() => first.createGlobalTable?.('retry_global', [])).toThrow('first schema failed');
      expect(
        mockPGliteQuery.mock.calls.filter((call) => String(call[0]).includes('CREATE TABLE')),
      ).toHaveLength(1);
      await expect(second.query('SELECT 2')).resolves.toEqual({ rows: [], rowCount: 0 });
      await expect(first.disconnect()).rejects.toThrow('first schema failed');
      await second.disconnect();
      expect(mockPGliteClose).toHaveBeenCalledTimes(2);
    });
  });

  // ==========================================================================
  // Pending table creations awaited before queries
  // ==========================================================================

  describe('pending table creation synchronization', () => {
    it('should await pending table creations before executing a query', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      const executionOrder: string[] = [];

      // First call is from init, make PGlite query track order
      mockPGliteQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('CREATE TABLE')) {
          executionOrder.push('create');
        } else {
          executionOrder.push('query');
        }
        return { rows: [], rowCount: 0 };
      });

      await adapter.init?.();

      const fields: Field[] = [{ name: 'name', type: 'text' }];
      adapter.createTable?.('sync_test', fields);

      await adapter.query('SELECT * FROM sync_test', []);

      // CREATE TABLE should come before the SELECT query
      const createIdx = executionOrder.indexOf('create');
      const queryIdx = executionOrder.lastIndexOf('query');
      expect(createIdx).toBeLessThan(queryIdx);
    });

    it('should propagate table creation errors on query', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      // Init succeeds
      mockPGliteQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });

      await adapter.init?.();

      // Make CREATE TABLE fail
      mockPGliteQuery.mockRejectedValueOnce(new Error('CREATE TABLE failed'));

      const fields: Field[] = [{ name: 'title', type: 'text' }];
      adapter.createTable?.('fail_table', fields);

      await expect(adapter.query('SELECT 1', [])).rejects.toThrow('CREATE TABLE failed');
    });

    it('should clear pending creations after successful execution', async () => {
      const adapter = universalPostgresAdapter({ provider: 'pglite' });

      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.init?.();

      const fields: Field[] = [{ name: 'name', type: 'text' }];
      adapter.createTable?.('clear_test', fields);

      // First query waits for pending creations
      await adapter.query('SELECT 1', []);

      // Second query should not wait again (pending list cleared)
      mockPGliteQuery.mockClear();
      mockPGliteQuery.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.query('SELECT 2', []);

      // Only the SELECT 2 query, no CREATE TABLE repeated
      const calls = mockPGliteQuery.mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toBe('SELECT 2');
    });
  });

  // ==========================================================================
  // SSL configuration passthrough
  // ==========================================================================

  describe('SSL configuration', () => {
    it('should pass SSL config from getSSLConfig for sslmode=require', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb?sslmode=require',
      });

      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.connect();

      // The Pool mock stores _opts  -  check that ssl was passed
      expect((mockPool as Record<string, unknown>)._opts).toBeDefined();
      const opts = (mockPool as Record<string, unknown>)._opts as Record<string, unknown>;
      expect(opts.ssl).toEqual({ rejectUnauthorized: true });
    });

    it('should pass false for SSL when sslmode is not specified', async () => {
      const adapter = universalPostgresAdapter({
        connectionString: 'postgresql://user:pass@localhost/testdb',
      });

      mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });

      await adapter.connect();

      const opts = (mockPool as Record<string, unknown>)._opts as Record<string, unknown>;
      expect(opts.ssl).toBe(false);
    });
  });
});
