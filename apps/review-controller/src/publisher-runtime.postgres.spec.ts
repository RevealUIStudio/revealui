import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  createReviewControllerDatabase,
  openPublisherDatabase,
} from '@revealui/db/review-controller';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { makePublisherDatabaseMigrationPlan } from './database-migration.js';
import { PostgresPublisherJournal, type PublisherRecord } from './publisher-journal.js';

// This lane owns an ephemeral Unix-only native cluster. No supplied database
// URL, personal credential, existing cluster or hosted provider is accepted.
let directory: string;
let binaries: string;
let libraries: string | undefined;
const port = '55433';
function command(name: string, args: string[], input?: string): string {
  return execFileSync(join(binaries, name), args, {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: directory,
      LANG: 'C.UTF-8',
      ...(libraries ? { LD_LIBRARY_PATH: libraries } : {}),
    },
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
function fixtureUrl(role: string): string {
  const url = new URL(`postgresql://${role}@localhost:${port}/revealfleet-publisher`);
  url.searchParams.set('host', directory);
  return url.href;
}
function ownerSql(
  input: string,
  database = 'revealfleet-publisher',
  role = 'synthetic_migration_owner',
): string {
  return command(
    'psql',
    [
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      directory,
      '-p',
      port,
      '-U',
      role,
      '-d',
      database,
      '-A',
      '-t',
    ],
    input,
  );
}

beforeAll(() => {
  if (process.platform === 'win32' || process.getuid?.() === 0)
    throw new Error('publisher_native_fixture_requires_unprivileged_unix');
  binaries =
    process.env.REVEALFLEET_PUBLISHER_TEST_POSTGRES_BIN ??
    execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
  if (!isAbsolute(binaries)) throw new Error('publisher_native_fixture_binary_path_denied');
  libraries = process.env.REVEALFLEET_PUBLISHER_TEST_POSTGRES_LIB;
  if (libraries && !isAbsolute(libraries))
    throw new Error('publisher_native_fixture_library_path_denied');
  directory = mkdtempSync(join(tmpdir(), 'revealfleet-publisher-postgres-'));
  if (!/^[\w/.-]+$/.test(directory)) throw new Error('publisher_native_fixture_path_denied');
  if (!/^postgres \(PostgreSQL\) 18\./.test(command('postgres', ['--version'])))
    throw new Error('publisher_native_fixture_requires_postgresql_18');
  command('initdb', [
    '-D',
    join(directory, 'data'),
    '-U',
    'synthetic_owner',
    '--auth-local=trust',
    '--auth-host=reject',
    '--no-locale',
    '--encoding=UTF8',
  ]);
  command('pg_ctl', [
    '-D',
    join(directory, 'data'),
    '-l',
    join(directory, 'postgres.log'),
    '-o',
    `-k ${directory} -h '' -p ${port} -c unix_socket_permissions=0700`,
    '-w',
    'start',
  ]);
  ownerSql(
    'CREATE ROLE synthetic_migration_owner LOGIN CREATEDB CREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS;',
    'postgres',
    'synthetic_owner',
  );
  command('createdb', [
    '-h',
    directory,
    '-p',
    port,
    '-U',
    'synthetic_owner',
    '-O',
    'synthetic_migration_owner',
    'revealfleet-publisher',
  ]);
  ownerSql(makePublisherDatabaseMigrationPlan());
});

afterAll(() => {
  if (directory && existsSync(join(directory, 'data', 'postmaster.pid')))
    command('pg_ctl', ['-D', join(directory, 'data'), '-m', 'immediate', '-w', 'stop']);
  if (directory) rmSync(directory, { recursive: true, force: true });
});

it('reuses the maintained publisher migration and preserves its journal on repeat', () => {
  ownerSql(makePublisherDatabaseMigrationPlan());
  expect(ownerSql('SELECT count(*) FROM drizzle.__drizzle_migrations;').trim()).toBe('2');
  expect(ownerSql("SELECT tablename FROM pg_tables WHERE schemaname = 'public';").trim()).toBe(
    'review_controller_publisher_journal',
  );
  expect(
    ownerSql(
      "SELECT rolpassword IS NULL FROM pg_authid WHERE rolname = 'revealfleet-publisher';",
      'revealfleet-publisher',
      'synthetic_owner',
    ).trim(),
  ).toBe('t');
});

it('rejects a foreign database and foreign objects without adopting or modifying them', () => {
  expect(() =>
    ownerSql(makePublisherDatabaseMigrationPlan(), 'revealfleet-publisher', 'synthetic_owner'),
  ).toThrow('publisher_migration_owner_required');
  expect(() => ownerSql(makePublisherDatabaseMigrationPlan(), 'postgres')).toThrow(
    'publisher_migration_database_denied',
  );
  expect(
    ownerSql("SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL;", 'postgres').trim(),
  ).toBe('t');
  ownerSql('CREATE TABLE controller_private (secret text);');
  try {
    expect(() => ownerSql(makePublisherDatabaseMigrationPlan())).toThrow(
      'publisher_migration_foreign_objects_denied',
    );
    expect(ownerSql("SELECT to_regclass('public.controller_private') IS NOT NULL;").trim()).toBe(
      't',
    );
  } finally {
    ownerSql('DROP TABLE controller_private;');
  }
});

it('refuses changed migration hashes and elevated runtime membership', () => {
  const hash = ownerSql(
    'SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at LIMIT 1;',
  ).trim();
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  ownerSql(
    "UPDATE drizzle.__drizzle_migrations SET hash = repeat('f', 64) WHERE created_at = 1791561600000;",
  );
  try {
    expect(() => ownerSql(makePublisherDatabaseMigrationPlan())).toThrow(
      'publisher_migration_history_conflict',
    );
  } finally {
    ownerSql(
      `UPDATE drizzle.__drizzle_migrations SET hash = '${hash}' WHERE created_at = 1791561600000;`,
    );
  }
  ownerSql('CREATE ROLE synthetic_parent; GRANT synthetic_parent TO "revealfleet-publisher";');
  try {
    expect(() => ownerSql(makePublisherDatabaseMigrationPlan())).toThrow(
      'publisher_migration_effective_authority_denied',
    );
  } finally {
    ownerSql('REVOKE synthetic_parent FROM "revealfleet-publisher"; DROP ROLE synthetic_parent;');
  }
});

it('holds an exclusive native session across recovery, rejects competitors, and cannot reconnect after termination', async () => {
  const owner = createReviewControllerDatabase(fixtureUrl('synthetic_owner'));
  const runtimeUrl = fixtureUrl('revealfleet-publisher');
  const lost = vi.fn();
  const first = await openPublisherDatabase(runtimeUrl, lost);
  try {
    await expect(openPublisherDatabase(runtimeUrl, vi.fn())).rejects.toThrow(
      'publisher_database_startup_denied',
    );
    const journal = new PostgresPublisherJournal(first.db);
    expect(() => ownerSql(makePublisherDatabaseMigrationPlan())).toThrow(
      'publisher_migration_runtime_active',
    );
    const row = {
      submissionKey: 'a'.repeat(64),
      manifestSha256: 'b'.repeat(64),
      branch: 'revealfleet/publish/12345678-1234-4123-8123-123456789abc',
      stage: 'prepared' as const,
    };
    await journal.begin(row);
    await journal.advance(row, { ...row, stage: 'tree', treeSha: 'c'.repeat(40) });
    await expect(new PostgresPublisherJournal(owner.db).recoverInterrupted()).rejects.toThrow(
      'publisher_runtime_already_active',
    );
    await owner.db.execute(
      sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'revealfleet-publisher'`,
    );
    await vi.waitFor(() => expect(lost).toHaveBeenCalled());
    await expect(journal.ready()).rejects.toThrow();
    const replacement = await openPublisherDatabase(runtimeUrl, vi.fn());
    try {
      const recovered = new PostgresPublisherJournal(replacement.db);
      expect(await recovered.recoverInterrupted()).toBe(1);
      expect((await recovered.begin(row)).record).toEqual({
        ...row,
        stage: 'held',
        treeSha: 'c'.repeat(40),
        errorCode: 'publisher_execution_interrupted',
      });
      expect(await recovered.recoverInterrupted()).toBe(0);
      await expect(journal.ready()).rejects.toThrow();
    } finally {
      await replacement.close();
    }
  } finally {
    await first.close();
    await owner.close();
  }
});

it('restores all durable prefixes and terminal facts before admitting recovered publication', async () => {
  const runtime = await openPublisherDatabase(fixtureUrl('revealfleet-publisher'), vi.fn());
  const journal = new PostgresPublisherJournal(runtime.db);
  const prefixes = ['prepared', 'tree', 'commit', 'branch', 'draft', 'complete', 'held'] as const;
  const saved: PublisherRecord[] = [];
  try {
    for (const [index, stage] of prefixes.entries()) {
      const row = {
        submissionKey: String(index + 1).repeat(64),
        manifestSha256: 'e'.repeat(64),
        branch: 'revealfleet/publish/12345678-1234-4123-8123-123456789abc',
        stage: 'prepared' as const,
      };
      await journal.begin(row);
      let current: PublisherRecord = row;
      if (stage === 'held') {
        const next = {
          ...current,
          stage: 'held' as const,
          errorCode: 'publisher_runtime_unconfigured',
        };
        await journal.advance(current, next);
        current = next;
      } else {
        for (const nextStage of ['tree', 'commit', 'branch', 'draft', 'complete'] as const) {
          if (current.stage === stage) break;
          const next = {
            ...current,
            stage: nextStage,
            ...(nextStage === 'tree' ? { treeSha: 'c'.repeat(40) } : {}),
            ...(nextStage === 'commit' ? { commitSha: 'd'.repeat(40) } : {}),
            ...(nextStage === 'draft' ? { pullRequest: index + 1 } : {}),
          };
          await journal.advance(current, next);
          current = next;
        }
      }
      saved.push(current);
    }
  } finally {
    await runtime.close();
  }
  const connectionArgs = ['-h', directory, '-p', port, '-U', 'synthetic_owner'];
  const backup = join(directory, 'journal.dump');
  command('pg_dump', [...connectionArgs, '-d', 'revealfleet-publisher', '-Fc', '-f', backup]);
  command('dropdb', [...connectionArgs, 'revealfleet-publisher']);
  command('createdb', [
    ...connectionArgs,
    '-O',
    'synthetic_migration_owner',
    'revealfleet-publisher',
  ]);
  command('pg_restore', [
    ...connectionArgs,
    '-d',
    'revealfleet-publisher',
    '--exit-on-error',
    backup,
  ]);
  // Database-level privileges are outside a single-database dump, so the test
  // explicitly restores the synthetic connection boundary before runtime boot.
  ownerSql(`REVOKE ALL ON DATABASE "revealfleet-publisher" FROM PUBLIC;
    GRANT CONNECT ON DATABASE "revealfleet-publisher" TO "revealfleet-publisher";`);
  const restored = await openPublisherDatabase(fixtureUrl('revealfleet-publisher'), vi.fn());
  try {
    const recovered = new PostgresPublisherJournal(restored.db);
    for (const row of saved)
      expect(
        (
          await recovered.begin({
            ...row,
            stage: 'prepared',
            treeSha: undefined,
            commitSha: undefined,
            pullRequest: undefined,
            errorCode: undefined,
          })
        ).record,
      ).toEqual(row);
    expect(await recovered.recoverInterrupted()).toBe(5);
    for (const row of saved) {
      const actual = (
        await recovered.begin({
          submissionKey: row.submissionKey,
          manifestSha256: row.manifestSha256,
          branch: row.branch,
          stage: 'prepared',
        })
      ).record;
      expect(actual).toEqual(
        ['complete', 'held'].includes(row.stage)
          ? row
          : {
              ...row,
              stage: 'held',
              errorCode: 'publisher_execution_interrupted',
            },
      );
      await expect(recovered.advance(actual, { ...actual, stage: 'complete' })).rejects.toThrow();
    }
    expect(await recovered.recoverInterrupted()).toBe(0);
  } finally {
    await restored.close();
  }
  const facts = ownerSql(
    'SELECT state::text FROM public.review_controller_publisher_journal ORDER BY submission_key;',
  );
  ownerSql(makePublisherDatabaseMigrationPlan());
  expect(
    ownerSql(
      'SELECT state::text FROM public.review_controller_publisher_journal ORDER BY submission_key;',
    ),
  ).toBe(facts);
});
