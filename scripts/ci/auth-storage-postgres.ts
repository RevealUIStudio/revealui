/**
 * Required PostgreSQL lane. A successful Vitest process alone is insufficient:
 * the named concurrency suite must report at least one test, all passed.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const AUTH_ROOT = join(ROOT, 'packages/auth');
const TEST_FILE = 'src/__tests__/database-storage.postgres.test.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function assertPostgresTestsPassed(report: unknown): number {
  if (
    !isRecord(report) ||
    report.success !== true ||
    !Array.isArray(report.testResults) ||
    report.testResults.length !== 1
  ) {
    throw new Error('PostgreSQL suite must produce one successful test-file report');
  }
  const suite: unknown = report.testResults[0];
  if (
    !isRecord(suite) ||
    suite.name !== join(AUTH_ROOT, TEST_FILE) ||
    !Array.isArray(suite.assertionResults) ||
    suite.assertionResults.length === 0
  ) {
    throw new Error('PostgreSQL concurrency suite did not execute any tests');
  }
  for (const result of suite.assertionResults as unknown[]) {
    if (!isRecord(result) || result.status !== 'passed') {
      throw new Error(
        'Every PostgreSQL concurrency test must pass; skipped or pending tests fail this lane',
      );
    }
  }
  return suite.assertionResults.length;
}

function main(): void {
  if (!process.env.AUTH_STORAGE_TEST_DATABASE_URL?.trim()) {
    throw new Error(
      'AUTH_STORAGE_TEST_DATABASE_URL is required; use a disposable loopback revealui_auth_storage_test database',
    );
  }
  const reports = join(ROOT, '.test-integration');
  mkdirSync(reports, { recursive: true });
  const reportPath = join(mkdtempSync(join(reports, 'auth-postgres-')), 'report.json');
  const result = spawnSync(
    'pnpm',
    [
      'exec',
      'vitest',
      'run',
      TEST_FILE,
      '--allowOnly=false',
      '--passWithNoTests=false',
      '--reporter=default',
      '--reporter=json',
      `--outputFile=${reportPath}`,
    ],
    {
      cwd: AUTH_ROOT,
      stdio: 'inherit',
      env: { ...process.env, DATABASE_URL: '', POSTGRES_URL: '' },
    },
  );
  if (result.error || result.signal || result.status !== 0) {
    throw new Error('PostgreSQL concurrency test process failed');
  }
  const count = assertPostgresTestsPassed(JSON.parse(readFileSync(reportPath, 'utf8')));
  process.stdout.write(
    `PostgreSQL concurrency: ${count} passed, zero skipped. Report: ${reportPath}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
