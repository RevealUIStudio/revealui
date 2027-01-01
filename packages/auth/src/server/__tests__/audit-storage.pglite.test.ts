/**
 * Audit storage boundary (GAP-338, GAP-355) against PGlite.
 *
 * Writes and reads audit events through the real DrizzleAuditStore so the
 * severity mapping, payload round trip, legacy row reconstruction, write
 * failure rails, env parity checks and the boot self-test run as in production.
 */

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import type { AuditEvent, AuditSystem } from '@revealui/security/server';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: TestDb;

vi.mock('@revealui/db/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@revealui/db/client')>();
  return { ...actual, getClient: () => testDb.drizzle };
});
vi.mock('@revealui/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@revealui/db')>();
  return { ...actual, getClient: () => testDb.drizzle };
});

import {
  __resetAuditSignerForTest,
  assertAuditStorageEnv,
  auditStorageSelfTest,
  createAuditStore,
  DrizzleBackedAuditStorage,
  getAuditRowSigner,
  installAuditStorage,
  mapSeverityToDb,
} from '../audit-storage.js';

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    type: 'auth.login',
    severity: 'low',
    actor: { id: 'user-1', type: 'user' },
    action: 'login',
    result: 'success',
    ...overrides,
  } as AuditEvent;
}

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
  vi.unstubAllEnvs();
  __resetAuditSignerForTest();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  __resetAuditSignerForTest();
  // audit_log is append-only; tests isolate rows by unique actor ids instead.
});

describe('mapSeverityToDb', () => {
  it('maps the security vocabulary onto the audit_log CHECK vocabulary', () => {
    expect(mapSeverityToDb('low')).toBe('info');
    expect(mapSeverityToDb('medium')).toBe('warn');
    expect(mapSeverityToDb('high')).toBe('critical');
    expect(mapSeverityToDb('critical')).toBe('critical');
  });
});

describe('getAuditRowSigner', () => {
  it('is undefined in unsigned mode and caches the resolution', () => {
    vi.stubEnv('REVEALUI_AUDIT_SIGNING_KEY', '');
    expect(getAuditRowSigner()).toBeUndefined();
    expect(getAuditRowSigner()).toBeUndefined();
  });

  it('builds an Ed25519 signer when a signing key is configured', () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    vi.stubEnv(
      'REVEALUI_AUDIT_SIGNING_KEY',
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    const signer = getAuditRowSigner();
    expect(typeof signer).toBe('function');
    expect(createAuditStore(testDb.drizzle as never)).toBeDefined();
  });
});

describe('DrizzleBackedAuditStorage', () => {
  it('writes every severity and reads the full event back', async () => {
    const storage = new DrizzleBackedAuditStorage(testDb.drizzle as never);
    const actor = `actor-${randomUUID()}`;
    for (const severity of ['low', 'medium', 'high', 'critical'] as const) {
      await storage.write(event({ severity, actor: { id: actor, type: 'user' } }));
    }
    const found = await storage.query({ actorId: actor });
    expect(found).toHaveLength(4);
    expect(await storage.count({ actorId: actor })).toBe(4);
  });

  it('filters by mapped severity, type, resource and result', async () => {
    const storage = new DrizzleBackedAuditStorage(testDb.drizzle as never);
    const actor = `actor-${randomUUID()}`;
    await storage.write(
      event({
        actor: { id: actor, type: 'user' },
        severity: 'medium',
        resource: { type: 'site', id: 'site-1' },
      } as Partial<AuditEvent>),
    );
    await storage.write(
      event({
        actor: { id: actor, type: 'user' },
        severity: 'low',
        result: 'failure',
        resource: { type: 'page', id: 'page-1' },
      } as Partial<AuditEvent>),
    );
    expect(await storage.query({ actorId: actor, severity: ['medium', 'medium'] })).toHaveLength(1);
    expect(await storage.query({ actorId: actor, types: ['auth.login'] })).toHaveLength(2);
    expect(await storage.query({ actorId: actor, resourceType: 'site' })).toHaveLength(1);
    expect(await storage.query({ actorId: actor, resourceId: 'page-1' })).toHaveLength(1);
    expect(await storage.query({ actorId: actor, result: ['failure'] })).toHaveLength(1);
    expect(
      await storage.query({
        actorId: actor,
        startDate: new Date(Date.now() - 60_000),
        endDate: new Date(Date.now() + 60_000),
        limit: 10,
        offset: 0,
      }),
    ).toHaveLength(2);
  });

  it('writes through the transaction db passed in the write context', async () => {
    const storage = new DrizzleBackedAuditStorage(testDb.drizzle as never);
    const actor = `actor-${randomUUID()}`;
    await storage.write(event({ actor: { id: actor, type: 'user' } }), {
      db: testDb.drizzle,
    } as never);
    expect(await storage.count({ actorId: actor })).toBe(1);
  });

  it('rejects a write context db that cannot execute queries', async () => {
    const storage = new DrizzleBackedAuditStorage(testDb.drizzle as never);
    await expect(storage.write(event(), { db: {} } as never)).rejects.toThrow(
      /cannot execute queries/,
    );
    await expect(storage.write(event(), { db: null } as never)).rejects.toThrow(
      /cannot execute queries/,
    );
  });

  it('records and rethrows a failed append', async () => {
    const storage = new DrizzleBackedAuditStorage(testDb.drizzle as never);
    const dup = event();
    await storage.write(dup);
    await expect(storage.write(dup)).rejects.toThrow();
  });

  it('reconstructs legacy rows that have no full event payload', async () => {
    const storage = new DrizzleBackedAuditStorage(testDb.drizzle as never);
    const actor = `legacy-${randomUUID()}`;
    await testDb.drizzle.execute(
      sql`INSERT INTO audit_log (id, timestamp, event_type, severity, agent_id, payload)
          VALUES (${randomUUID()}, now(), 'legacy.event', 'warn', ${actor}, '{"note":"x"}'::jsonb)`,
    );
    await testDb.drizzle.execute(
      sql`INSERT INTO audit_log (id, timestamp, event_type, severity, agent_id, payload)
          VALUES (${randomUUID()}, now(), 'legacy.odd', 'critical', ${actor}, 'null'::jsonb)`,
    );
    const found = await storage.query({ actorId: actor });
    expect(found).toHaveLength(2);
    const warn = found.find((e) => e.type === 'legacy.event');
    expect(warn?.severity).toBe('medium');
    expect(warn?.actor.id).toBe(actor);
    expect(found.find((e) => e.type === 'legacy.odd')?.severity).toBe('critical');
  });
});

describe('assertAuditStorageEnv', () => {
  it('passes in test when a database connection is configured', () => {
    expect(() =>
      assertAuditStorageEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://u:p@localhost/db',
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it('fails closed when no database connection is configured', () => {
    expect(() => assertAuditStorageEnv({ NODE_ENV: 'test' } as NodeJS.ProcessEnv)).toThrow(
      /AUDIT STORAGE ENV PARITY FAILED: no usable database/,
    );
  });

  it('fails a production deploy that has no audit signing key', () => {
    expect(() =>
      assertAuditStorageEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://u:p@localhost/db',
      } as NodeJS.ProcessEnv),
    ).toThrow(/REVEALUI_AUDIT_SIGNING_KEY is not set/);
  });

  it('passes a production deploy that has a signing key', () => {
    expect(() =>
      assertAuditStorageEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://u:p@localhost/db',
        REVEALUI_AUDIT_SIGNING_KEY: 'present',
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });
});

describe('installAuditStorage and auditStorageSelfTest', () => {
  it('installs persistent storage and completes the write and read back self-test', async () => {
    installAuditStorage();
    await expect(auditStorageSelfTest()).resolves.toBeUndefined();
  });

  it('records the failure and rethrows when the round trip cannot find the event', async () => {
    const fake = {
      log: vi.fn(async () => ({ id: 'written' })),
      query: vi.fn(async () => []),
    } as unknown as AuditSystem;
    await expect(auditStorageSelfTest(fake)).rejects.toThrow(/SELF-TEST FAILED/);
  });

  it('records the failure and rethrows when the write throws a non-Error', async () => {
    const fake = {
      log: vi.fn(async () => {
        throw 'boom';
      }),
      query: vi.fn(async () => []),
    } as unknown as AuditSystem;
    await expect(auditStorageSelfTest(fake)).rejects.toBe('boom');
  });
});
