import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReviewControllerDatabase } from '@revealui/db/review-controller';
import { sql } from 'drizzle-orm';
import { makePublisherDatabaseMigrationPlan } from '../src/database-migration.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (!args.length) {
    const result = spawnSync(
      'pnpm',
      ['exec', 'drizzle-kit', 'migrate', '--config=drizzle.config.ts'],
      {
        stdio: 'inherit',
      },
    );
    if (result.error || result.status !== 0) throw new Error('controller_migration_failed');
    return;
  }
  if (
    args.length !== 2 ||
    args[0] !== '--publisher' ||
    !['--sql', '--apply'].includes(args[1] ?? '')
  )
    throw new Error('usage: db:migrate [--publisher --sql | --publisher --apply]');
  const plan = makePublisherDatabaseMigrationPlan();
  if (args[1] === '--sql') {
    process.stdout.write(plan);
    return;
  }
  const connectionString = process.env.REVEALFLEET_PUBLISHER_MIGRATION_DATABASE_URL;
  if (!connectionString) throw new Error('publisher_migration_owner_connection_required');
  const url = new URL(connectionString);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    decodeURIComponent(url.pathname) !== '/revealfleet-publisher' ||
    decodeURIComponent(url.username) === 'revealfleet-publisher'
  )
    throw new Error('publisher_migration_owner_connection_denied');
  const database = createReviewControllerDatabase(connectionString);
  try {
    await database.db.execute(sql.raw(plan));
    process.stdout.write(
      'Publisher database provisioned; credentials and runtime activation held.\n',
    );
  } finally {
    await database.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    // Database/URL errors can contain credentials. Never relay their details.
    process.stderr.write('database migration denied\n');
    process.exitCode = 1;
  });
}
