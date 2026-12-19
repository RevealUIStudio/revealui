/**
 * GAP-338: signed audit appends must allocate their `seq` values with a driver
 * that binds every parameter as text.
 *
 * `nextSeqValues` runs `generate_series(1, $1)`. On PostgreSQL 17 and 18 an
 * untyped `$1` infers integer and works, but a `$1` typed as text fails with
 * 42883 (`function generate_series(integer, text) does not exist`), which fails
 * every signed append before the INSERT, including the admin boot self-test.
 * The query casts the bound (`$1::int`) so both bindings resolve.
 *
 * This runs the real migrations on PGlite and sends the exact SQL that
 * `DrizzleAuditStore` builds, with each parameter declared as text and as
 * untyped. The uncast query is run once on purpose, to prove this harness
 * reproduces the text-typed failure. Whether the Neon HTTP proxy binds as text
 * is not proven by this test; the live driver cause still needs to be captured.
 */
import { randomUUID } from 'node:crypto';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AuditEntry, DrizzleAuditStore } from '../audit-store.js';
import type { Database } from '../client/index.js';
import { auditLog } from '../schema/audit-log.js';

const TEXT_OID = 25;
const UNKNOWN_OID = 0;

function makeEntry(): AuditEntry {
  return {
    id: randomUUID(),
    timestamp: new Date('2026-01-01T00:00:00Z'),
    eventType: 'security.audit_self_test',
    severity: 'info',
    agentId: 'system',
    payload: {},
    policyViolations: [],
  };
}

describe('DrizzleAuditStore seq allocation with a text-typed or untyped parameter driver (GAP-338)', () => {
  let testDb: TestDb;
  const dialect = new PgDialect();

  beforeEach(async () => {
    testDb = await createTestDb();
  });

  afterEach(async () => {
    await testDb.close();
  });

  /** A db whose execute() sends each bound parameter with the given type OID. */
  function dbWithParamType(oid: number): Database {
    const execute = async (query: Parameters<PgDialect['sqlToQuery']>[0]): Promise<unknown[]> => {
      const built = dialect.sqlToQuery(query);
      const result = await testDb.pglite.query(built.sql, built.params.map(String), {
        paramTypes: built.params.map(() => oid),
      });
      return result.rows;
    };
    return new Proxy(testDb.drizzle, {
      get(target, prop) {
        if (prop === 'execute') return execute;
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as Database;
  }

  for (const [label, oid] of [
    ['text-typed', TEXT_OID],
    ['untyped', UNKNOWN_OID],
  ] as const) {
    it(`signed append and batch append work when the driver binds parameters ${label}`, async () => {
      const store = new DrizzleAuditStore(dbWithParamType(oid), () => 'v1.ed25519.kid.sig');

      await store.append(makeEntry());
      await store.appendBatch([makeEntry(), makeEntry(), makeEntry()]);

      const rows = await testDb.drizzle.select().from(auditLog);
      expect(rows).toHaveLength(4);
      const seqs = rows.map((row) => Number(row.seq)).sort((a, b) => a - b);
      expect(new Set(seqs).size).toBe(4);
      for (let i = 1; i < seqs.length; i += 1) {
        expect(seqs[i]).toBe((seqs[i - 1] as number) + 1);
      }
      expect(rows.every((row) => row.signature === 'v1.ed25519.kid.sig')).toBe(true);
    });
  }

  it('harness check: the uncast bound is rejected when the driver types it as text', async () => {
    await expect(
      testDb.pglite.query(
        "SELECT nextval(pg_get_serial_sequence('audit_log', 'seq')) AS seq FROM generate_series(1, $1)",
        ['1'],
        { paramTypes: [TEXT_OID] },
      ),
    ).rejects.toThrow('generate_series');
  });

  it('a failed allocation keeps the driver error as the cause', async () => {
    const failing = new Proxy(testDb.drizzle, {
      get(target, prop) {
        if (prop === 'execute') {
          return async () => {
            throw new Error('Failed query: nextval', {
              cause: new Error('function generate_series(integer, text) does not exist'),
            });
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as Database;
    const store = new DrizzleAuditStore(failing, () => 'v1.ed25519.kid.sig');

    const error: unknown = await store.append(makeEntry()).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('generate_series(integer, text)');
    expect((error as Error).cause).toBeInstanceOf(Error);
  });
});
