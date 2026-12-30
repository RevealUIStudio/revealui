/**
 * Operator-only Studio CRM routes against the real migrations (PGlite).
 *
 * Each write commits with exactly one audit_log row in the same transaction;
 * a failed audit write rolls the mutation back. Server-owned fields cannot be
 * set by the client. Error bodies and audit payloads never carry submitted
 * names, emails or notes. Synthetic values only.
 */

import { __resetAuditSignerForTest } from '@revealui/auth/audit-storage';
import { type AuditStorage, audit, InMemoryAuditStorage } from '@revealui/core/security';
import type { Database } from '@revealui/db/client';
import { auditLog, crmActivities, crmContacts, crmDeals, users } from '@revealui/db/schema';
import { createTestDb, type TestDb } from '@revealui/db/testing';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleBackedAuditStorage } from '../../lib/audit-storage.js';
import crmApp from '../admin/crm.js';

// Simulates an archive that lands after a handler's live read: while `stale` is set, the
// deal read reports the row as live, so only the guarded update can notice the archive.
// `reads` records the id and lock option of every deal read.
const race = vi.hoisted(() => ({ stale: false, reads: [] as unknown[] }));
vi.mock('@revealui/db/queries/crm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@revealui/db/queries/crm')>();
  return {
    ...actual,
    getCrmDeal: async (...args: Parameters<typeof actual.getCrmDeal>) => {
      race.reads.push({ id: args[1], options: args[2] });
      const row = await actual.getCrmDeal(...args);
      return race.stale && row ? { ...row, archivedAt: null } : row;
    },
  };
});

const OPERATOR = {
  id: 'crm-operator-1',
  role: 'admin',
  emailVerified: true as const,
  _json: { roles: ['super-admin'] },
};
const TENANT_ADMIN = { id: 'crm-tenant-admin-1', role: 'admin', emailVerified: true as const };

const failingStorage: AuditStorage = {
  write: async () => {
    throw new Error('audit storage unavailable');
  },
  query: async () => [],
  count: async () => 0,
};

let testDb: TestDb;
const originalFlag = process.env.REVEALUI_CRM_ENABLED;

function db(): Database {
  return testDb.drizzle as unknown as Database;
}

function createApp(user: typeof OPERATOR | typeof TENANT_ADMIN = OPERATOR) {
  const app = new Hono<{ Variables: { user: typeof user; db: Database } }>();
  app.use('*', async (c, next) => {
    c.set('user', user);
    c.set('db', db());
    await next();
  });
  app.route('/', crmApp);
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ success: false, error: err.message }, err.status);
    }
    return c.json({ success: false, error: 'Internal server error' }, 500);
  });
  return app;
}

/** Loose view of a JSON body: one record, a list, or a stage move pair. */
type Payload = Record<string, unknown> & {
  id: string;
  deal: Record<string, unknown>;
  activity: Record<string, unknown>;
  length: number;
};

async function call(method: string, path: string, body?: unknown, user = OPERATOR) {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await createApp(user).request(path, init);
  const text = await res.text();
  return {
    status: res.status,
    text,
    json: (text ? JSON.parse(text) : {}) as { success?: boolean; error?: string; data: Payload },
  };
}

async function auditRows() {
  return testDb.drizzle.select().from(auditLog);
}

async function createDeal(title = 'Demo Pilot'): Promise<string> {
  const res = await call('POST', '/deals', { title });
  expect(res.status).toBe(201);
  return res.json.data.id;
}

describe('CRM routes (PGlite)', () => {
  beforeEach(async () => {
    process.env.REVEALUI_CRM_ENABLED = 'true';
    __resetAuditSignerForTest();
    testDb = await createTestDb();
    await testDb.drizzle.insert(users).values([
      { id: OPERATOR.id, name: 'Demo Operator', role: 'admin' },
      { id: TENANT_ADMIN.id, name: 'Demo Tenant Admin', role: 'admin' },
    ]);
    audit.setStorage(new DrizzleBackedAuditStorage(db()));
  });

  afterEach(async () => {
    race.stale = false;
    audit.setStorage(new InMemoryAuditStorage());
    if (originalFlag === undefined) delete process.env.REVEALUI_CRM_ENABLED;
    else process.env.REVEALUI_CRM_ENABLED = originalFlag;
    await testDb.close();
  });

  it('creates a deal owned by the operator with one audit row and no PII in it', async () => {
    const org = await call('POST', '/organizations', { name: 'Example Agency Client' });
    const contact = await call('POST', '/contacts', {
      displayName: 'Demo Buyer',
      email: 'Buyer@Example.invalid',
      organizationId: org.json.data.id,
    });
    expect(contact.json.data.email).toBe('buyer@example.invalid');
    const deal = await call('POST', '/deals', {
      title: 'Demo Pilot',
      organizationId: org.json.data.id,
      primaryContactId: contact.json.data.id,
      nextActionAt: '2030-01-02T15:00:00.000Z',
    });

    expect(deal.status).toBe(201);
    expect(deal.json.data.ownerId).toBe(OPERATOR.id);
    expect(deal.json.data.nextActionAt).toBe('2030-01-02T15:00:00.000Z');
    const rows = await auditRows();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => (row.payload as { action: string }).action)).toEqual([
      'crm_organization.created',
      'crm_contact.created',
      'crm_deal.created',
    ]);
    const payloads = JSON.stringify(rows.map((row) => row.payload));
    for (const value of ['Example Agency Client', 'Demo Buyer', 'example.invalid', 'Demo Pilot']) {
      expect(payloads).not.toContain(value);
    }
  });

  it('rejects client-set ownerId and writes nothing', async () => {
    const res = await call('POST', '/deals', { title: 'Demo Pilot', ownerId: TENANT_ADMIN.id });
    expect(res.status).toBe(400);
    expect(await testDb.drizzle.select().from(crmDeals)).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('rejects server-owned activity fields and stage_change from the client', async () => {
    const dealId = await createDeal();
    const before = (await auditRows()).length;
    for (const extra of [
      { authorId: TENANT_ADMIN.id },
      { occurredAt: '2020-01-01T00:00:00.000Z' },
      { externalRef: 'demo-ref' },
      { kind: 'stage_change' },
    ]) {
      const res = await call('POST', `/deals/${dealId}/activities`, {
        kind: 'note',
        body: 'Demo note',
        ...extra,
      });
      expect(res.status).toBe(400);
    }
    expect(await testDb.drizzle.select().from(crmActivities)).toHaveLength(0);
    expect(await auditRows()).toHaveLength(before);

    const ok = await call('POST', `/deals/${dealId}/activities`, {
      kind: 'call',
      body: 'Demo call summary',
    });
    expect(ok.status).toBe(201);
    expect(ok.json.data.authorId).toBe(OPERATOR.id);
    expect(ok.json.data.externalRef).toBeNull();
  });

  it('moves a stage with the stage_change activity and audit row together', async () => {
    const dealId = await createDeal();
    const res = await call('POST', `/deals/${dealId}/stage`, { to: 'consultation' });

    expect(res.status).toBe(200);
    expect(res.json.data.deal.stage).toBe('consultation');
    expect(res.json.data.activity.kind).toBe('stage_change');
    const activities = await testDb.drizzle
      .select()
      .from(crmActivities)
      .where(eq(crmActivities.dealId, dealId));
    expect(activities).toHaveLength(1);
    expect(activities[0]?.authorId).toBe(OPERATOR.id);
    const stageRows = (await auditRows()).filter(
      (row) => (row.payload as { action: string }).action === 'crm_deal.stage_changed',
    );
    expect(stageRows).toHaveLength(1);
    const stagePayload = stageRows[0]?.payload as { changes: unknown } | undefined;
    expect(stagePayload?.changes).toEqual({
      before: { stage: 'lead' },
      after: { stage: 'consultation' },
    });

    expect((await call('POST', `/deals/${dealId}/stage`, { to: 'consultation' })).status).toBe(409);
    expect((await call('POST', `/deals/${dealId}/stage`, { to: 'closed_lost' })).status).toBe(400);
  });

  it('rolls back the stage move and its activity when the audit write fails', async () => {
    const dealId = await createDeal();
    audit.setStorage(failingStorage);

    const res = await call('POST', `/deals/${dealId}/stage`, { to: 'pilot' });

    expect(res.status).toBe(500);
    expect(res.json).toMatchObject({ success: false, error: 'Audit write failed' });
    const [deal] = await testDb.drizzle.select().from(crmDeals).where(eq(crmDeals.id, dealId));
    expect(deal?.stage).toBe('lead');
    expect(await testDb.drizzle.select().from(crmActivities)).toHaveLength(0);
  });

  it('rolls back a create when the audit write fails', async () => {
    audit.setStorage(failingStorage);
    const res = await call('POST', '/contacts', { displayName: 'Demo Buyer' });
    expect(res.status).toBe(500);
    expect(await testDb.drizzle.select().from(crmContacts)).toHaveLength(0);
  });

  it('archives read only, restores, and audits both', async () => {
    const dealId = await createDeal();
    expect((await call('POST', `/deals/${dealId}/archive`)).status).toBe(200);
    expect((await call('POST', `/deals/${dealId}/archive`)).status).toBe(409);
    expect((await call('PATCH', `/deals/${dealId}`, { title: 'Demo Launch' })).status).toBe(409);
    expect((await call('GET', '/deals')).json.data).toHaveLength(0);
    expect((await call('GET', '/deals?includeArchived=true')).json.data).toHaveLength(1);
    expect((await call('POST', `/deals/${dealId}/restore`)).status).toBe(200);
    const actions = (await auditRows()).map((row) => (row.payload as { action: string }).action);
    expect(actions).toEqual(['crm_deal.created', 'crm_deal.archived', 'crm_deal.restored']);
  });

  it('audits an update with changed field names only', async () => {
    const dealId = await createDeal();
    const res = await call('PATCH', `/deals/${dealId}`, { nextActionNote: 'Send the demo recap' });
    expect(res.status).toBe(200);
    const rows = await auditRows();
    const last = rows[rows.length - 1]?.payload as { metadata: { fields: string[] } };
    expect(last.metadata.fields).toEqual(['nextActionNote']);
    expect(JSON.stringify(last)).not.toContain('demo recap');
    expect((await call('PATCH', `/deals/${dealId}`, {})).status).toBe(400);
  });

  it('enforces the page size cap', async () => {
    for (const title of ['Demo A', 'Demo B', 'Demo C']) await createDeal(title);
    expect((await call('GET', '/deals?limit=101')).status).toBe(400);
    expect((await call('GET', '/deals?limit=0')).status).toBe(400);
    const page = await call('GET', '/deals?limit=2');
    expect(page.json.data).toHaveLength(2);
    expect((await call('GET', '/deals?limit=2&offset=2')).json.data).toHaveLength(1);
  });

  it('never echoes submitted values in error bodies', async () => {
    const marker = 'demo-marker-value';
    const tooLong = await call('POST', '/organizations', { name: marker.repeat(40) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.text).not.toContain(marker);

    await call('POST', '/contacts', { displayName: 'Demo Buyer', email: 'dup@example.invalid' });
    const dup = await call('POST', '/contacts', {
      displayName: 'Demo Two',
      email: 'dup@example.invalid',
    });
    expect(dup.status).toBe(409);
    expect(dup.text).not.toContain('dup@example.invalid');

    const orphan = await call('POST', '/deals', {
      title: `Demo ${marker}`,
      organizationId: '00000000-0000-4000-8000-0000000000ff',
    });
    expect(orphan.status).toBe(422);
    expect(orphan.text).not.toContain(marker);
  });

  it('denies a tenant admin and writes nothing', async () => {
    const res = await call(
      'POST',
      '/deals',
      { title: 'Demo Pilot' },
      TENANT_ADMIN as typeof OPERATOR,
    );
    expect(res.status).toBe(403);
    expect(await testDb.drizzle.select().from(crmDeals)).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('answers a lost archive race with 409 and leaves the row unchanged', async () => {
    const dealId = await createDeal('Demo Pilot');
    expect((await call('POST', `/deals/${dealId}/archive`)).status).toBe(200);
    race.stale = true;

    const res = await call('PATCH', `/deals/${dealId}`, { title: 'Demo Changed' });

    expect(res.status).toBe(409);
    const [deal] = await testDb.drizzle.select().from(crmDeals).where(eq(crmDeals.id, dealId));
    expect(deal?.title).toBe('Demo Pilot');
    const actions = (await auditRows()).map((row) => (row.payload as { action: string }).action);
    expect(actions).toEqual(['crm_deal.created', 'crm_deal.archived']);
  });

  it('refuses a new contact or deal on an archived organization', async () => {
    const org = await call('POST', '/organizations', { name: 'Example Agency Client' });
    const orgId = org.json.data.id;
    const other = await call('POST', '/organizations', { name: 'Example Second Client' });
    const dealId = await createDeal('Demo Pilot');
    expect((await call('POST', `/organizations/${orgId}/archive`)).status).toBe(200);
    const before = (await auditRows()).length;

    const contact = await call('POST', '/contacts', {
      displayName: 'Demo Buyer',
      organizationId: orgId,
    });
    const deal = await call('POST', '/deals', { title: 'Demo Launch', organizationId: orgId });
    const move = await call('PATCH', `/deals/${dealId}`, { organizationId: orgId });

    expect([contact.status, deal.status, move.status]).toEqual([409, 409, 409]);
    expect(await testDb.drizzle.select().from(crmContacts)).toHaveLength(0);
    expect(await testDb.drizzle.select().from(crmDeals)).toHaveLength(1);
    expect(await auditRows()).toHaveLength(before);

    expect((await call('POST', `/organizations/${orgId}/restore`)).status).toBe(200);
    const ok = await call('POST', '/contacts', {
      displayName: 'Demo Buyer',
      organizationId: orgId,
    });
    expect(ok.status).toBe(201);
    const moved = await call('PATCH', `/deals/${dealId}`, { organizationId: other.json.data.id });
    expect(moved.status).toBe(200);
  });

  it('refuses an archived or missing primary contact on deal create and patch', async () => {
    const contact = await call('POST', '/contacts', { displayName: 'Demo Buyer' });
    const contactId = contact.json.data.id;
    const dealId = await createDeal('Demo Pilot');
    expect((await call('POST', `/contacts/${contactId}/archive`)).status).toBe(200);
    const before = (await auditRows()).length;

    const created = await call('POST', '/deals', {
      title: 'Demo Launch',
      primaryContactId: contactId,
    });
    const patched = await call('PATCH', `/deals/${dealId}`, { primaryContactId: contactId });
    const missing = await call('POST', '/deals', {
      title: 'Demo Care',
      primaryContactId: '00000000-0000-4000-8000-000000000000',
    });

    expect([created.status, patched.status, missing.status]).toEqual([409, 409, 422]);
    const deals = await testDb.drizzle.select().from(crmDeals);
    expect(deals).toHaveLength(1);
    expect(deals[0]?.primaryContactId).toBeNull();
    expect(await auditRows()).toHaveLength(before);

    expect((await call('POST', `/contacts/${contactId}/restore`)).status).toBe(200);
    const linked = await call('PATCH', `/deals/${dealId}`, { primaryContactId: contactId });
    expect(linked.status).toBe(200);
    const fresh = await call('POST', '/deals', { title: 'Demo Care', primaryContactId: contactId });
    expect(fresh.status).toBe(201);
    const cleared = await call('PATCH', `/deals/${dealId}`, { primaryContactId: null });
    expect(cleared.status).toBe(200);
  });

  it('share-locks the deal before logging an activity, so a racing archive waits', async () => {
    // PGlite runs one connection, so the race itself cannot be replayed here; this pins the
    // FOR SHARE read that makes a concurrent archive wait for the activity insert.
    const dealId = await createDeal('Demo Pilot');
    race.reads.length = 0;
    const logged = await call('POST', `/deals/${dealId}/activities`, {
      kind: 'note',
      body: 'Demo note',
    });
    expect(logged.status).toBe(201);
    expect(race.reads).toEqual([{ id: dealId, options: { lock: 'share' } }]);

    expect((await call('POST', `/deals/${dealId}/archive`)).status).toBe(200);
    const late = await call('POST', `/deals/${dealId}/activities`, {
      kind: 'note',
      body: 'Demo late note',
    });
    expect(late.status).toBe(409);
    expect(await testDb.drizzle.select().from(crmActivities)).toHaveLength(1);
  });

  it('creates deals open and closes them only through the stage move', async () => {
    for (const stage of ['closed_won', 'closed_lost']) {
      const res = await call('POST', '/deals', {
        title: 'Demo Pilot',
        stage,
        closedReason: 'Timing',
      });
      expect(res.status).toBe(400);
    }
    expect(await testDb.drizzle.select().from(crmDeals)).toHaveLength(0);
    expect((await call('POST', '/deals', { title: 'Demo Pilot', stage: 'pilot' })).status).toBe(
      201,
    );

    const dealId = await createDeal('Demo Launch');
    const won = await call('POST', `/deals/${dealId}/stage`, { to: 'closed_won' });
    expect(won.status).toBe(200);
    const activities = await testDb.drizzle
      .select()
      .from(crmActivities)
      .where(eq(crmActivities.dealId, dealId));
    expect(activities.map((activity) => activity.kind)).toEqual(['stage_change']);
  });

  it('answers NUL and control characters with 400, never 500, and writes nothing', async () => {
    const dealId = await createDeal();
    const before = (await auditRows()).length;
    const bad = ['\u0000', 'a\u0000b', 'a\u001fb', 'a\u202eb', 'a\u2066b'];

    const results: number[] = [];
    for (const value of bad) {
      results.push((await call('POST', '/organizations', { name: value })).status);
      results.push((await call('POST', '/organizations', { name: 'Demo', notes: value })).status);
      results.push(
        (await call('POST', `/deals/${dealId}/activities`, { kind: 'note', body: value })).status,
      );
      results.push((await call('PATCH', `/deals/${dealId}`, { nextActionNote: value })).status);
      results.push(
        (await call('POST', `/deals/${dealId}/stage`, { to: 'closed_lost', reason: value })).status,
      );
    }
    results.push((await call('GET', '/contacts?q=%00')).status);
    results.push((await call('GET', '/contacts?q=a%1Fb')).status);
    results.push((await call('GET', '/organizations?q=%00')).status);
    results.push((await call('GET', '/deals?ownerId=%00')).status);
    results.push((await call('GET', '/deals?ownerId=op%0A1')).status);

    expect(new Set(results)).toEqual(new Set([400]));
    expect(await auditRows()).toHaveLength(before);
    expect(await testDb.drizzle.select().from(crmActivities)).toHaveLength(0);
    const ok = await call('POST', `/deals/${dealId}/activities`, {
      kind: 'note',
      body: 'Line one\nLine two',
    });
    expect(ok.status).toBe(201);
  });

  it('rejects out-of-range amounts, scripted source refs and protocol-relative landing paths', async () => {
    const cases = [
      { title: 'Demo Pilot', amountCents: 2147483648 },
      { title: 'Demo Pilot', sourceRef: 'javascript:alert(1)' },
      { title: 'Demo Pilot', attribution: { landingPath: '//example.invalid/x' } },
    ];
    const statuses = await Promise.all(
      cases.map(async (body) => (await call('POST', '/deals', body)).status),
    );
    expect(statuses).toEqual([400, 400, 400]);
    const fine = await call('POST', '/deals', {
      title: 'Demo Pilot',
      amountCents: 2147483647,
      sourceRef: 'https://example.invalid/x',
      attribution: { landingPath: '/pricing' },
    });
    expect(fine.status).toBe(201);
  });

  it('returns 404 for the operator when the flag is off', async () => {
    process.env.REVEALUI_CRM_ENABLED = 'false';
    expect((await call('GET', '/deals')).status).toBe(404);
    expect((await call('POST', '/deals', { title: 'Demo Pilot' })).status).toBe(404);
    expect(await testDb.drizzle.select().from(crmDeals)).toHaveLength(0);
  });
});
