#!/usr/bin/env tsx

/**
 * Unreconciled Webhooks Check
 *
 * Queries the unreconciled_webhooks table for unresolved rows and prints a
 * summary: counts, event types, and age buckets.
 * Per-row fields are not written to stdout by default.
 *
 * Pass --private-detail for interactive private operator use to include row
 * details. Never pass --private-detail in public CI or shared logs.
 *
 * Exit codes:
 *   0 = no unresolved rows (or table doesn't exist yet)
 *   1 = unresolved rows found (prints JSON summary to stdout)
 *   2 = check failed
 *
 * Designed for GitHub Actions: the workflow renders stdout into an issue.
 */

import pg from 'pg';
import {
  safeErrorCode,
  summarizeUnreconciledRows,
  type UnreconciledSourceRow,
} from './unreconciled-alert-summary.js';

const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;

function fail(code: string): never {
  console.error(`Unreconciled check failed: ${code}`);
  process.exit(2);
}

process.on('uncaughtException', (err) => fail(safeErrorCode(err)));
process.on('unhandledRejection', (err) => fail(safeErrorCode(err)));

if (!DATABASE_URL) {
  fail('DATABASE_URL_MISSING');
}

const privateDetail = process.argv.includes('--private-detail');
const inCi = Boolean(
  process.env.GITHUB_ACTIONS ||
    (process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0'),
);

interface UnreconciledDetailRow {
  event_id: string;
  event_type: string;
  customer_id: string | null;
  stripe_object_id: string | null;
  error_trace: string;
  created_at: string;
}

async function main(databaseUrl: string): Promise<void> {
  if (privateDetail && inCi) {
    fail('PRIVATE_DETAIL_DISABLED_IN_CI');
  }
  const client = new pg.Client({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes('neon.tech') ? { rejectUnauthorized: true } : undefined,
  });
  client.on('error', (err) => fail(safeErrorCode(err)));

  try {
    await client.connect();

    // Check if table exists (may not be migrated in all environments)
    const tableCheck = await client.query(
      `SELECT to_regclass('public.unreconciled_webhooks') AS exists`,
    );
    if (!tableCheck.rows[0]?.exists) {
      console.log(
        JSON.stringify({
          count: 0,
          byEventType: {},
          byAge: {},
          note: 'table does not exist',
        }),
      );
      process.exit(0);
    }

    if (privateDetail) {
      const detail = await client.query<UnreconciledDetailRow>(
        `SELECT event_id, event_type, customer_id, stripe_object_id, error_trace, created_at
         FROM unreconciled_webhooks
         WHERE resolved_at IS NULL
         ORDER BY created_at ASC`,
      );
      const output = {
        count: detail.rows.length,
        rows: detail.rows.map((r) => ({
          eventId: r.event_id,
          eventType: r.event_type,
          customerId: r.customer_id,
          stripeObjectId: r.stripe_object_id,
          error: r.error_trace,
          createdAt: r.created_at,
        })),
      };
      console.log(JSON.stringify(output));
      process.exit(output.count > 0 ? 1 : 0);
    }

    const result = await client.query<UnreconciledSourceRow>(
      `SELECT event_type, created_at
       FROM unreconciled_webhooks
       WHERE resolved_at IS NULL
       ORDER BY created_at ASC`,
    );

    const output = summarizeUnreconciledRows(result.rows);
    console.log(JSON.stringify(output));
    process.exit(output.count > 0 ? 1 : 0);
  } finally {
    await client.end();
  }
}

main(DATABASE_URL ?? '').catch((err) => {
  fail(safeErrorCode(err));
});
