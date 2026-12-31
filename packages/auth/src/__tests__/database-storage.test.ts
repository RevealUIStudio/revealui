/**
 * DatabaseStorage Tests (T-04)
 *
 * Covers atomicUpdate race prevention, transaction error handling, incr
 * semantics, and TTL expiration.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockSelectLimit = vi.fn();
const mockSelectWhere = vi.fn(() => ({ limit: mockSelectLimit }));
const mockSelectFrom = vi.fn(() => ({ where: mockSelectWhere }));
const mockSelect = vi.fn(() => ({ from: mockSelectFrom }));
const mockInsertValues = vi.fn();
const mockOnConflictDoUpdate = vi.fn();
const mockDeleteWhere = vi.fn();
const mockTransaction = vi.fn();

const mockInsert = vi.fn().mockReturnValue({
  values: mockInsertValues.mockReturnValue({
    onConflictDoUpdate: mockOnConflictDoUpdate,
  }),
});

const mockDelete = vi.fn().mockReturnValue({
  where: mockDeleteWhere,
});

const mockDb = {
  select: mockSelect,
  insert: mockInsert,
  delete: mockDelete,
  transaction: mockTransaction,
};

vi.mock('@revealui/config', () => ({
  default: { database: { url: 'postgres://test:test@localhost/test' } },
}));

const mockWithTransaction = vi.fn(
  async (db: { transaction: typeof mockTransaction }, cb: (tx: unknown) => Promise<void>) =>
    db.transaction(cb),
);

vi.mock('@revealui/db/client', () => ({
  createRestClient: vi.fn(() => mockDb),
  withTransaction: (...args: Parameters<typeof mockWithTransaction>) =>
    mockWithTransaction(...args),
}));

vi.mock('@revealui/db/schema', () => ({
  rateLimits: { key: 'key', value: 'value', resetAt: 'resetAt', updatedAt: 'updatedAt' },
}));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((_col, _val) => ({ type: 'eq' })),
  and: vi.fn((...args: unknown[]) => ({ type: 'and', args })),
  gte: vi.fn((_col, _val) => ({ type: 'gte' })),
}));

// ─── Import under test ───────────────────────────────────────────────────────

import { DatabaseStorage } from '../server/storage/database.js';

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('DatabaseStorage', () => {
  let storage: DatabaseStorage;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSelectLimit.mockResolvedValue([]);
    storage = new DatabaseStorage('postgres://test:test@localhost/test');
  });

  describe('get', () => {
    it('returns value when key exists and not expired', async () => {
      mockSelectLimit.mockResolvedValue([{ value: '42' }]);
      const result = await storage.get('k');
      expect(result).toBe('42');
    });

    it('returns null when key does not exist', async () => {
      mockSelectLimit.mockResolvedValue([]);
      const result = await storage.get('missing');
      expect(result).toBeNull();
    });
  });

  describe('set', () => {
    it('inserts with upsert on conflict', async () => {
      mockOnConflictDoUpdate.mockResolvedValue(undefined);
      await storage.set('k', 'v', 60);
      expect(mockInsert).toHaveBeenCalled();
      expect(mockInsertValues).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'k', value: 'v' }),
      );
      expect(mockOnConflictDoUpdate).toHaveBeenCalled();
    });

    it('uses 24h default TTL when not specified', async () => {
      mockOnConflictDoUpdate.mockResolvedValue(undefined);
      const before = Date.now();
      await storage.set('k', 'v');
      const after = Date.now();

      const resetAt = mockInsertValues.mock.calls[0]?.[0]?.resetAt as Date;
      const diff = resetAt.getTime() - before;
      // Should be roughly 24 hours (86400s ± 1s tolerance)
      expect(diff).toBeGreaterThan(86399 * 1000);
      expect(diff).toBeLessThan(86401 * 1000 + (after - before));
    });
  });

  describe('del', () => {
    it('deletes the key', async () => {
      mockDeleteWhere.mockResolvedValue(undefined);
      await storage.del('k');
      expect(mockDelete).toHaveBeenCalled();
      expect(mockDeleteWhere).toHaveBeenCalled();
    });
  });

  describe('exists', () => {
    it('returns true when key exists', async () => {
      mockSelectLimit.mockResolvedValue([{ value: 'x' }]);
      expect(await storage.exists('k')).toBe(true);
    });

    it('returns false when key does not exist', async () => {
      mockSelectLimit.mockResolvedValue([]);
      expect(await storage.exists('missing')).toBe(false);
    });
  });

  describe('incr', () => {
    it('returns 1 for new key', async () => {
      // Transaction executes callback with tx that returns null (no existing entry)
      mockSelectLimit.mockResolvedValue([]);
      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        const txOnConflict = vi.fn().mockResolvedValue(undefined);
        const txValues = vi.fn().mockReturnValue({ onConflictDoUpdate: txOnConflict });
        const txInsert = vi.fn().mockReturnValue({ values: txValues });
        const tx = {
          select: mockSelect,
          insert: txInsert,
        };
        await cb(tx);
      });

      const result = await storage.incr('counter');
      expect(result).toBe(1);
    });

    it('increments existing value', async () => {
      mockSelectLimit.mockResolvedValue([{ value: '5' }]);
      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        const txOnConflict = vi.fn().mockResolvedValue(undefined);
        const txValues = vi.fn().mockReturnValue({ onConflictDoUpdate: txOnConflict });
        const txInsert = vi.fn().mockReturnValue({ values: txValues });
        const tx = {
          select: mockSelect,
          insert: txInsert,
        };
        await cb(tx);
      });

      const result = await storage.incr('counter');
      expect(result).toBe(6);
    });
  });

  describe('atomicUpdate  -  transaction path', () => {
    it('executes updater within transaction', async () => {
      mockSelectLimit.mockResolvedValue([]);
      const updater = vi.fn().mockReturnValue({ value: 'new', ttlSeconds: 60 });

      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        const txOnConflict = vi.fn().mockResolvedValue(undefined);
        const txValues = vi.fn().mockReturnValue({ onConflictDoUpdate: txOnConflict });
        const txInsert = vi.fn().mockReturnValue({ values: txValues });
        const tx = {
          select: mockSelect,
          insert: txInsert,
        };
        await cb(tx);
      });

      await storage.atomicUpdate('k', updater);
      expect(updater).toHaveBeenCalledWith(null);
      expect(mockWithTransaction).toHaveBeenCalledOnce();
      expect(mockWithTransaction.mock.calls[0]?.[0]).toBe(mockDb);
      expect(mockTransaction).toHaveBeenCalledOnce();
    });

    it('passes existing value to updater', async () => {
      mockSelectLimit.mockResolvedValue([{ value: 'old' }]);
      const updater = vi.fn().mockReturnValue({ value: 'updated', ttlSeconds: 60 });

      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        const txOnConflict = vi.fn().mockResolvedValue(undefined);
        const txValues = vi.fn().mockReturnValue({ onConflictDoUpdate: txOnConflict });
        const txInsert = vi.fn().mockReturnValue({ values: txValues });
        const tx = {
          select: mockSelect,
          insert: txInsert,
        };
        await cb(tx);
      });

      await storage.atomicUpdate('k', updater);
      expect(updater).toHaveBeenCalledWith('old');
    });

    it('treats expired entries as null', async () => {
      mockSelectLimit.mockResolvedValue([]);
      const updater = vi.fn().mockReturnValue({ value: 'fresh', ttlSeconds: 60 });

      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        const txOnConflict = vi.fn().mockResolvedValue(undefined);
        const txValues = vi.fn().mockReturnValue({ onConflictDoUpdate: txOnConflict });
        const txInsert = vi.fn().mockReturnValue({ values: txValues });
        const tx = {
          select: mockSelect,
          insert: txInsert,
        };
        await cb(tx);
      });

      await storage.atomicUpdate('k', updater);
      expect(updater).toHaveBeenCalledWith(null);
    });
  });

  describe('atomicUpdate  -  transaction errors', () => {
    it('propagates a transaction capability error without a non-atomic retry', async () => {
      mockTransaction.mockRejectedValue(new Error('transaction is not supported'));

      const updater = vi.fn().mockReturnValue({ value: 'should-not-run', ttlSeconds: 60 });

      await expect(storage.atomicUpdate('k', updater)).rejects.toThrow(
        'transaction is not supported',
      );
      expect(updater).not.toHaveBeenCalled();
      expect(mockSelectLimit).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('propagates errors containing the word Transaction', async () => {
      mockTransaction.mockRejectedValue(new Error('Transaction not available in serverless'));

      const updater = vi.fn().mockReturnValue({ value: 'should-not-run', ttlSeconds: 60 });

      await expect(storage.atomicUpdate('k', updater)).rejects.toThrow('Transaction not available');
      expect(updater).not.toHaveBeenCalled();
    });

    it('re-throws real database errors (not transaction-related)', async () => {
      mockTransaction.mockRejectedValue(new Error('Connection refused'));

      const updater = vi.fn().mockReturnValue({ value: 'x', ttlSeconds: 60 });

      await expect(storage.atomicUpdate('k', updater)).rejects.toThrow('Connection refused');
    });

    it('re-throws constraint violation errors', async () => {
      mockTransaction.mockRejectedValue(new Error('duplicate key violates unique constraint'));

      const updater = vi.fn().mockReturnValue({ value: 'x', ttlSeconds: 60 });

      await expect(storage.atomicUpdate('k', updater)).rejects.toThrow('unique constraint');
    });

    it('re-throws deadlock errors', async () => {
      mockTransaction.mockRejectedValue(new Error('deadlock detected'));

      const updater = vi.fn().mockReturnValue({ value: 'x', ttlSeconds: 60 });

      await expect(storage.atomicUpdate('k', updater)).rejects.toThrow('deadlock');
    });

    it('handles non-Error thrown values in fallback check', async () => {
      mockTransaction.mockRejectedValue('some string error');

      const updater = vi.fn().mockReturnValue({ value: 'x', ttlSeconds: 60 });

      // String "some string error" doesn't contain "transaction" → should re-throw
      await expect(storage.atomicUpdate('k', updater)).rejects.toBe('some string error');
    });
  });

  describe('atomicUpdate  -  updater return value', () => {
    it('writes the value returned by the updater to the database', async () => {
      let insertedValue: string | undefined;

      mockTransaction.mockImplementation(async (cb: (tx: unknown) => Promise<void>) => {
        const txOnConflict = vi.fn().mockResolvedValue(undefined);
        const txValues = vi.fn().mockImplementation((vals: { value: string }) => {
          insertedValue = vals.value;
          return { onConflictDoUpdate: txOnConflict };
        });
        const txInsert = vi.fn().mockReturnValue({ values: txValues });
        const tx = {
          select: mockSelect,
          insert: txInsert,
        };
        await cb(tx);
      });

      await storage.atomicUpdate('k', () => ({ value: 'computed-result', ttlSeconds: 120 }));
      expect(insertedValue).toBe('computed-result');
    });
  });
});
