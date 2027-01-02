import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks (vitest hoists vi.mock; mock factories must reference hoisted).
// ---------------------------------------------------------------------------
const hoisted = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  selectMock: vi.fn(),
  insertMock: vi.fn(),
  getClientMock: vi.fn(),
  customersListMock: vi.fn(),
  sendCronFailureAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@revealui/core/observability/logger', () => ({ logger: hoisted.logger }));

vi.mock('@revealui/db/schema', () => ({
  users: {
    id: Symbol('users.id'),
    stripeCustomerId: Symbol('users.stripeCustomerId'),
  },
  accountSubscriptions: {
    accountId: Symbol('accountSubscriptions.accountId'),
    stripeCustomerId: Symbol('accountSubscriptions.stripeCustomerId'),
  },
  unreconciledWebhooks: {
    eventId: Symbol('unreconciledWebhooks.eventId'),
    eventType: Symbol('unreconciledWebhooks.eventType'),
    customerId: Symbol('unreconciledWebhooks.customerId'),
    stripeObjectId: Symbol('unreconciledWebhooks.stripeObjectId'),
    objectType: Symbol('unreconciledWebhooks.objectType'),
    errorTrace: Symbol('unreconciledWebhooks.errorTrace'),
  },
}));

vi.mock('@revealui/db', () => ({
  getClient: () => hoisted.getClientMock(),
}));

vi.mock('stripe', () => {
  class MockStripe {
    customers = { list: hoisted.customersListMock };
  }
  return { default: MockStripe };
});

// GAP-131: route uses protectedStripe from @revealui/services. Mock the wrapper
// directly so we don't pull in supabase/resilience.ts (which imports
// `createLogger` and would force this test to mock a wider observability surface).
vi.mock('@revealui/services', () => ({
  protectedStripe: {
    customers: { list: hoisted.customersListMock },
  },
}));

vi.mock('../../../lib/cron-alerts.js', () => ({
  sendCronFailureAlert: (...args: unknown[]) => hoisted.sendCronFailureAlert(...args),
}));

import reconcileApp from '../reconcile-customers.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface SelectQueueEntry {
  /** Marker indicating which table this select should match. */
  table: 'users' | 'accountSubscriptions' | 'unreconciledWebhooks';
  /** Rows to return from the limit() terminator. */
  rows: unknown[];
}

/**
 * Build a db mock that handles the route's three select shapes (users
 * lookup, accountSubscriptions lookup, unreconciledWebhooks idempotency
 * check) and a single insert pipeline (unreconciledWebhooks alert write).
 *
 * Each call to `db.select()` consumes the next entry off `selectQueue`.
 * That keeps test arrangement obvious — assert about queue order, not
 * about which Drizzle column symbol the route reached for first.
 */
function buildDbMock(opts: {
  selectQueue: SelectQueueEntry[];
  insertResolves?: boolean;
  insertRejection?: Error;
}) {
  const { selectQueue, insertResolves = true, insertRejection } = opts;

  hoisted.selectMock.mockImplementation(() => {
    const next = selectQueue.shift();
    if (!next) {
      throw new Error('selectQueue underflow — test did not arrange enough select responses');
    }
    const limitMock = vi.fn().mockResolvedValue(next.rows);
    const whereMock = vi.fn().mockReturnValue({ limit: limitMock });
    const fromMock = vi.fn().mockReturnValue({ where: whereMock });
    return { from: fromMock };
  });

  if (insertRejection) {
    const valuesMock = vi.fn().mockRejectedValue(insertRejection);
    hoisted.insertMock.mockReturnValue({ values: valuesMock });
  } else if (insertResolves) {
    const valuesMock = vi.fn().mockResolvedValue({ rowCount: 1 });
    hoisted.insertMock.mockReturnValue({ values: valuesMock });
  }

  return { select: hoisted.selectMock, insert: hoisted.insertMock };
}

function makeStripeCustomer(overrides: {
  id: string;
  email?: string | null;
  created?: number;
  deleted?: boolean;
  metadata?: Record<string, string>;
}) {
  return {
    id: overrides.id,
    object: 'customer' as const,
    email: overrides.email ?? null,
    created: overrides.created ?? Math.floor(Date.now() / 1000) - 60,
    deleted: overrides.deleted,
    metadata: overrides.metadata ?? {},
  };
}

/** Live Studio Consultation invoice stamp: deal=consultation_<date>. */
const STUDIO_CONSULTATION_METADATA = {
  buyer: 'network_buyer',
  client: 'agency_client',
  deal: 'consultation_2026_09_24',
  end_client: 'end_client_example',
  stage_b_fee: 'waived_network',
};

function makeStripeListResponse(
  customers: Array<ReturnType<typeof makeStripeCustomer>>,
  hasMore = false,
) {
  return {
    object: 'list' as const,
    data: customers,
    has_more: hasMore,
    url: '/v1/customers',
  };
}

async function invoke(secret?: string) {
  return reconcileApp.fetch(
    new Request('http://localhost/reconcile-customers', {
      method: 'POST',
      headers: secret ? { 'X-Cron-Secret': secret } : {},
    }),
  );
}

const GOOD_SECRET = 'test-reconcile-customers-secret-xxxxxx';

function setEnv(overrides: Record<string, string | undefined> = {}) {
  process.env.REVEALUI_CRON_SECRET = GOOD_SECRET;
  process.env.STRIPE_SECRET_KEY = 'sk_test_xxxx';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv();
});

afterEach(() => {
  delete process.env.REVEALUI_CRON_SECRET;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.RECONCILE_CUSTOMERS_BATCH_SIZE;
  delete process.env.RECONCILE_CUSTOMERS_LOOKBACK_DAYS;
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
describe('reconcile-customers auth', () => {
  it('returns 401 when X-Cron-Secret is missing', async () => {
    const res = await invoke();
    expect(res.status).toBe(401);
    expect(hoisted.customersListMock).not.toHaveBeenCalled();
  });

  it('returns 401 when X-Cron-Secret is wrong length (timingSafeEqual guard)', async () => {
    const res = await invoke('short');
    expect(res.status).toBe(401);
    expect(hoisted.customersListMock).not.toHaveBeenCalled();
  });

  it('returns 401 when X-Cron-Secret value mismatches', async () => {
    const res = await invoke('x'.repeat(GOOD_SECRET.length));
    expect(res.status).toBe(401);
    expect(hoisted.customersListMock).not.toHaveBeenCalled();
  });

  it('returns 200 with valid secret', async () => {
    hoisted.getClientMock.mockReturnValue(buildDbMock({ selectQueue: [] }));
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([]));
    const res = await invoke(GOOD_SECRET);
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Env gating
// ---------------------------------------------------------------------------
describe('reconcile-customers env gating', () => {
  it('returns 503 when STRIPE_SECRET_KEY is missing', async () => {
    setEnv({ STRIPE_SECRET_KEY: undefined });
    const res = await invoke(GOOD_SECRET);
    expect(res.status).toBe(503);
    expect(hoisted.customersListMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Empty Stripe response
// ---------------------------------------------------------------------------
describe('reconcile-customers empty Stripe response', () => {
  it('returns scanned=0 and writes nothing when Stripe returns no customers', async () => {
    hoisted.getClientMock.mockReturnValue(buildDbMock({ selectQueue: [] }));
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([]));
    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      skippedDryRun: number;
    };
    expect(res.status).toBe(200);
    expect(body.scanned).toBe(0);
    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body.skippedDryRun).toBe(0);
    expect(hoisted.insertMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Orphan detection — single new orphan
// ---------------------------------------------------------------------------
describe('reconcile-customers orphan detection', () => {
  it('detects a single orphan and writes one alert row', async () => {
    const orphan = makeStripeCustomer({ id: 'cus_orphan_1', email: 'lost@example.com' });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan]));

    // Per-customer queue: users miss, subscriptions miss, idempotency miss.
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      results: Array<{ customerId: string; outcome: string }>;
    };

    expect(res.status).toBe(200);
    expect(body.scanned).toBe(1);
    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body).not.toHaveProperty('results');

    // Insert called once with the synthetic event id + ORPHAN_EVENT_TYPE.
    expect(hoisted.insertMock).toHaveBeenCalledTimes(1);
    expect(hoisted.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('orphaned Stripe customer detected'),
      undefined,
      expect.objectContaining({ createdUnix: expect.any(Number) }),
    );
  });

  it('treats a customer with a matching users row as matched (no alert)', async () => {
    const matched = makeStripeCustomer({ id: 'cus_matched_1' });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([matched]));

    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [{ table: 'users', rows: [{ id: 'usr_local_1' }] }],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      results: Array<{ outcome: string }>;
    };
    expect(body.scanned).toBe(1);
    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
  });

  it('treats a customer with a matching accountSubscriptions row as matched (no alert)', async () => {
    const matched = makeStripeCustomer({ id: 'cus_matched_via_sub' });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([matched]));

    // users miss, accountSubscriptions hit
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [{ accountId: 'acct_local_1' }] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ outcome: string }>;
    };
    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
  });

  it('mixed batch — only the orphan is flagged', async () => {
    const orphan = makeStripeCustomer({ id: 'cus_orphan_mix', email: 'lost@example.com' });
    const matched = makeStripeCustomer({ id: 'cus_matched_mix' });
    // Order matters: orphan first, matched second.
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan, matched]));

    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          // orphan path
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
          // matched path
          { table: 'users', rows: [{ id: 'usr_local_1' }] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      results: Array<{ customerId: string; outcome: string }>;
    };
    expect(body.scanned).toBe(2);
    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Idempotency — re-running with same orphan does NOT double-alert
// ---------------------------------------------------------------------------
describe('reconcile-customers idempotency', () => {
  it('does not write a second alert when the orphan already has an unreconciled row', async () => {
    const orphan = makeStripeCustomer({ id: 'cus_orphan_known' });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan]));

    // users miss, accountSubscriptions miss, idempotency HIT (already tracked).
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [{ eventId: 'cron-orphan:cus_orphan_known' }] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ outcome: string }>;
    };
    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(0); // already tracked → no fresh alert
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    // CRITICAL log only fires on a fresh write.
    expect(hoisted.logger.error).not.toHaveBeenCalled();
  });

  it('treats a primary-key conflict on insert as already-tracked (multi-region race)', async () => {
    const orphan = makeStripeCustomer({ id: 'cus_orphan_race' });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan]));

    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          // idempotency MISS — but insert will race.
          { table: 'unreconciledWebhooks', rows: [] },
        ],
        insertRejection: new Error('duplicate key value violates unique constraint'),
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ outcome: string }>;
    };
    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'insert into unreconciledWebhooks raced; treating as already-tracked',
      ),
      expect.any(Object),
    );
  });
});

// ---------------------------------------------------------------------------
// Pagination bound
// ---------------------------------------------------------------------------
describe('reconcile-customers pagination bound', () => {
  it('logs WARN when Stripe reports has_more (deeper backlog than batch)', async () => {
    const customer = makeStripeCustomer({ id: 'cus_p1' });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([customer], true));

    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [{ table: 'users', rows: [{ id: 'usr_p1' }] }],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as { scanned: number; hasMore: boolean };
    expect(body.scanned).toBe(1);
    expect(body.hasMore).toBe(true);
    expect(hoisted.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Stripe pagination indicates more customers'),
      expect.objectContaining({ scanned: 1 }),
    );
  });

  it('does not log WARN when Stripe response is fully consumed', async () => {
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([], false));
    hoisted.getClientMock.mockReturnValue(buildDbMock({ selectQueue: [] }));

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as { hasMore: boolean };
    expect(body.hasMore).toBe(false);
    // The pagination WARN message should not appear.
    const paginationWarnCalls = hoisted.logger.warn.mock.calls.filter((args) =>
      typeof args[0] === 'string' ? args[0].includes('Stripe pagination') : false,
    );
    expect(paginationWarnCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Stripe error handling
// ---------------------------------------------------------------------------
describe('reconcile-customers Stripe error handling', () => {
  it('returns 502 when stripe.customers.list throws', async () => {
    hoisted.customersListMock.mockRejectedValueOnce(new Error('Stripe is down'));
    hoisted.getClientMock.mockReturnValue(buildDbMock({ selectQueue: [] }));

    const res = await invoke(GOOD_SECRET);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; detail: string };
    expect(body.error).toBe('stripe-error');
    expect(body.detail).toContain('Stripe is down');
    expect(hoisted.logger.error).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Studio Consultation invoice customers are expected without product rows
// ---------------------------------------------------------------------------
describe('reconcile-customers Studio Consultation skip', () => {
  it('skips a consultation-metadata customer without insert or CRITICAL alert', async () => {
    const consultation = makeStripeCustomer({
      id: 'cus_consultation_1',
      email: 'buyer@example.com',
      metadata: STUDIO_CONSULTATION_METADATA,
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([consultation]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      results: Array<{ customerId: string; email: string | null; outcome: string }>;
    };

    expect(res.status).toBe(200);
    expect(body.scanned).toBe(1);
    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    expect(hoisted.logger.error).not.toHaveBeenCalled();
    expect(hoisted.sendCronFailureAlert).not.toHaveBeenCalled();
    expect(hoisted.logger.info).toHaveBeenCalledWith(
      '[reconcile-customers] skipped Studio Consultation invoice customer',
      expect.objectContaining({
        reason: 'studio-consultation-metadata',
      }),
    );
  });

  it('still alerts an ordinary orphan that lacks consultation metadata', async () => {
    // `deal=consultation` is not the agency stamp. Only `consultation_<date>` skips.
    const orphan = makeStripeCustomer({
      id: 'cus_orphan_plain',
      email: 'lost@example.com',
      metadata: { revealui_user_id: 'user_missing_row', deal: 'consultation' },
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ customerId: string; outcome: string }>;
    };

    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).toHaveBeenCalledTimes(1);
    expect(hoisted.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('orphaned Stripe customer detected'),
      undefined,
      expect.objectContaining({ createdUnix: expect.any(Number) }),
    );
    expect(hoisted.sendCronFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        jobName: 'reconcile-customers',
        severity: 'error',
      }),
    );
  });

  it('still matches a consultation-metadata customer when a users row exists', async () => {
    const consultation = makeStripeCustomer({
      id: 'cus_consultation_user',
      metadata: STUDIO_CONSULTATION_METADATA,
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([consultation]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [{ table: 'users', rows: [{ id: 'usr_local_1' }] }],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ outcome: string }>;
    };

    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    expect(hoisted.sendCronFailureAlert).not.toHaveBeenCalled();
    expect(hoisted.logger.error).not.toHaveBeenCalled();
  });

  it('skips a dry-run metadata customer and does not write or change orphan rows', async () => {
    const dryRun = makeStripeCustomer({
      id: 'cus_dry_run_1',
      email: 'rehearsal@example.com',
      metadata: { dry_run: 'true' },
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([dryRun]));
    const update = vi.fn(() => {
      throw new Error('must not update existing rows');
    });
    const remove = vi.fn(() => {
      throw new Error('must not delete existing rows');
    });
    const db = buildDbMock({
      selectQueue: [
        { table: 'users', rows: [] },
        { table: 'accountSubscriptions', rows: [] },
      ],
    });
    hoisted.getClientMock.mockReturnValue({ ...db, update, delete: remove });

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ customerId: string; email: string | null; outcome: string }>;
    };

    expect(res.status).toBe(200);
    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(hoisted.logger.error).not.toHaveBeenCalled();
    expect(hoisted.sendCronFailureAlert).not.toHaveBeenCalled();
    expect(hoisted.logger.info).toHaveBeenCalledWith(
      '[reconcile-customers] skipped dry-run customer',
      expect.objectContaining({
        reason: 'dry-run-metadata',
      }),
    );
  });

  it('still alerts when dry_run metadata is explicitly false', async () => {
    const orphan = makeStripeCustomer({
      id: 'cus_not_dry_run',
      metadata: { dry_run: 'false' },
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ customerId: string; outcome: string }>;
    };

    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).toHaveBeenCalledTimes(1);
  });

  it('still matches a dry-run metadata customer when a users row exists', async () => {
    const dryRun = makeStripeCustomer({
      id: 'cus_dry_run_user',
      metadata: { dry_run: 'dry_run' },
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([dryRun]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [{ table: 'users', rows: [{ id: 'usr_local_dry' }] }],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      results: Array<{ outcome: string }>;
    };

    expect(body.orphaned).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
  });

  // Only explicit dry-run stamps suppress the orphan alert. Each case runs the
  // same scan as the tests above: no local user row, no subscription row.
  async function scanDryRunValue(value: string) {
    const customer = makeStripeCustomer({
      id: 'cus_dry_run_value',
      metadata: { dry_run: value },
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([customer]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      orphaned: number;
      alerted: number;
      skippedDryRun: number;
      results: Array<{ customerId: string; outcome: string }>;
    };
  }

  it.each([
    'true',
    'TRUE',
    ' true ',
    '1',
    'yes',
    'Yes',
    'dry_run',
    ' DRY_RUN ',
  ])('skips a customer whose dry_run metadata is the explicit dry-run value %j', async (value) => {
    const body = await scanDryRunValue(value);

    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body.skippedDryRun).toBe(1);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    expect(hoisted.sendCronFailureAlert).not.toHaveBeenCalled();
  });

  it.each([
    'False',
    'FALSE',
    ' false ',
    '0',
    'no',
    'NO',
    'off',
    'Off',
    '',
    '   ',
    'maybe',
  ])('still alerts when dry_run metadata is %j, which is not an explicit dry-run value', async (value) => {
    const body = await scanDryRunValue(value);

    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body.skippedDryRun).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).toHaveBeenCalledTimes(1);
  });

  it('counts skipped dry-run customers in the response and the completion summary log', async () => {
    const dryRunA = makeStripeCustomer({ id: 'cus_count_dry_a', metadata: { dry_run: 'true' } });
    const dryRunB = makeStripeCustomer({ id: 'cus_count_dry_b', metadata: { dry_run: 'yes' } });
    const orphan = makeStripeCustomer({ id: 'cus_count_orphan' });
    const matched = makeStripeCustomer({ id: 'cus_count_matched' });
    hoisted.customersListMock.mockResolvedValueOnce(
      makeStripeListResponse([dryRunA, dryRunB, orphan, matched]),
    );
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          // dry-run A path
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          // dry-run B path
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          // orphan path
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
          // matched path
          { table: 'users', rows: [{ id: 'usr_local_count' }] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      skippedDryRun: number;
    };

    expect(res.status).toBe(200);
    expect(body.scanned).toBe(4);
    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body.skippedDryRun).toBe(2);
    expect(hoisted.insertMock).toHaveBeenCalledTimes(1);
    expect(hoisted.logger.info).toHaveBeenCalledWith('[reconcile-customers] scan complete', {
      scanned: 4,
      orphaned: 1,
      alerted: 1,
      skippedDryRun: 2,
    });
  });

  it('reports skippedDryRun 0 when no customer is skipped as a dry run', async () => {
    const orphan = makeStripeCustomer({ id: 'cus_count_none_orphan' });
    const consultation = makeStripeCustomer({
      id: 'cus_count_none_consultation',
      metadata: { deal: 'consultation_2026_09_24' },
    });
    const matchedDryRun = makeStripeCustomer({
      id: 'cus_count_none_matched',
      metadata: { dry_run: 'true' },
    });
    hoisted.customersListMock.mockResolvedValueOnce(
      makeStripeListResponse([orphan, consultation, matchedDryRun]),
    );
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          // orphan path
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
          // consultation skip path
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          // dry-run stamp but a local user row, so it stays matched and uncounted
          { table: 'users', rows: [{ id: 'usr_local_none' }] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      scanned: number;
      orphaned: number;
      alerted: number;
      skippedDryRun: number;
    };

    expect(res.status).toBe(200);
    expect(body.scanned).toBe(3);
    expect(body.orphaned).toBe(1);
    expect(body.alerted).toBe(1);
    expect(body.skippedDryRun).toBe(0);
    expect(hoisted.logger.info).toHaveBeenCalledWith(
      '[reconcile-customers] scan complete',
      expect.objectContaining({ skippedDryRun: 0 }),
    );
  });

  it('skips a studio deal customer without changing an existing orphan row', async () => {
    const consultation = makeStripeCustomer({
      id: 'cus_consultation_existing',
      metadata: STUDIO_CONSULTATION_METADATA,
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([consultation]));
    const update = vi.fn(() => {
      throw new Error('must not update existing rows');
    });
    const remove = vi.fn(() => {
      throw new Error('must not delete existing rows');
    });
    const db = buildDbMock({
      selectQueue: [
        { table: 'users', rows: [] },
        { table: 'accountSubscriptions', rows: [] },
      ],
    });
    hoisted.getClientMock.mockReturnValue({ ...db, update, delete: remove });

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      results: Array<{ customerId: string; outcome: string }>;
    };

    expect(body.orphaned).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('still matches a consultation-metadata customer when an accountSubscriptions row exists', async () => {
    const consultation = makeStripeCustomer({
      id: 'cus_consultation_sub',
      metadata: { deal: 'consultation_future_book_pay' },
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([consultation]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [{ accountId: 'acct_local_1' }] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as {
      orphaned: number;
      alerted: number;
      results: Array<{ outcome: string }>;
    };

    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(body).not.toHaveProperty('results');
    expect(hoisted.insertMock).not.toHaveBeenCalled();
    expect(hoisted.sendCronFailureAlert).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Deleted customers are skipped
// ---------------------------------------------------------------------------
describe('reconcile-customers deleted customers', () => {
  it('skips deleted Stripe customers — no lookup, no alert', async () => {
    const deletedCustomer = makeStripeCustomer({ id: 'cus_deleted', deleted: true });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([deletedCustomer]));
    // Empty selectQueue — no lookups should happen.
    hoisted.getClientMock.mockReturnValue(buildDbMock({ selectQueue: [] }));

    const res = await invoke(GOOD_SECRET);
    const body = (await res.json()) as { scanned: number; orphaned: number; alerted: number };
    expect(body.scanned).toBe(1);
    expect(body.orphaned).toBe(0);
    expect(body.alerted).toBe(0);
    expect(hoisted.insertMock).not.toHaveBeenCalled();
  });
});

describe('reconcile-customers PII and Stripe ID redaction regression', () => {
  const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  const STRIPE_ID_RE = /\b(?:cus|sub|pi|in)_/;

  it('emits no email or Stripe ID in errorTrace, logger.error, sendCronFailureAlert, or HTTP 200 JSON', async () => {
    const orphan = makeStripeCustomer({
      id: 'cus_TESTFIXTURE',
      email: 'buyer@example.invalid',
    });
    hoisted.customersListMock.mockResolvedValueOnce(makeStripeListResponse([orphan]));
    hoisted.getClientMock.mockReturnValue(
      buildDbMock({
        selectQueue: [
          { table: 'users', rows: [] },
          { table: 'accountSubscriptions', rows: [] },
          { table: 'unreconciledWebhooks', rows: [] },
        ],
      }),
    );

    const res = await invoke(GOOD_SECRET);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const bodyJson = JSON.stringify(body);
    expect(body).not.toHaveProperty('results');
    expect(bodyJson).not.toMatch(EMAIL_RE);
    expect(bodyJson).not.toMatch(STRIPE_ID_RE);

    const valuesMock = hoisted.insertMock.mock.results[0]?.value?.values as ReturnType<
      typeof vi.fn
    >;
    const inserted = valuesMock?.mock.calls[0]?.[0] as { errorTrace?: string };
    expect(inserted?.errorTrace).toBe(
      'ERR_ORPHANED_STRIPE_CUSTOMER: manual reconciliation required via Stripe Dashboard',
    );
    expect(inserted?.errorTrace).not.toMatch(EMAIL_RE);
    expect(inserted?.errorTrace).not.toMatch(STRIPE_ID_RE);

    const errLogJson = JSON.stringify(hoisted.logger.error.mock.calls);
    expect(errLogJson).not.toMatch(EMAIL_RE);
    expect(errLogJson).not.toMatch(STRIPE_ID_RE);

    const alertJson = JSON.stringify(hoisted.sendCronFailureAlert.mock.calls);
    expect(alertJson).not.toMatch(EMAIL_RE);
    expect(alertJson).not.toMatch(STRIPE_ID_RE);
  });
});
