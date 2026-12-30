#!/usr/bin/env tsx

/**
 * Unreconciled Webhooks Check
 *
 * Queries the unreconciled_webhooks table for unresolved rows and prints a
 * summary: counts, event types, and age buckets.
 * Per-row fields are not written to stdout.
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

async function main(databaseUrl: string): Promise<void> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes('neon.tech') ? { rejectUnauthorized: false } : undefined,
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
