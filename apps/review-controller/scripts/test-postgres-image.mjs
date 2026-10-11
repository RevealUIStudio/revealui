import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

readFileSync('/.dockerenv');
assert.notEqual(process.getuid(), 0);
for (const name of [
  'DATABASE_URL',
  'POSTGRES_URL',
  'REVIEW_CONTROLLER_MIGRATION_DATABASE_URL',
  'REVIEW_CONTROLLER_TEST_RUNTIME_DATABASE_URL',
  'REVEALFLEET_PUBLISHER_MIGRATION_DATABASE_URL',
  'REVEALFLEET_PUBLISHER_DATABASE_URL',
]) {
  assert.equal(process.env[name], undefined, 'fixture refuses supplied database credentials');
}
const directory = mkdtempSync(join(tmpdir(), 'review-controller-postgres-'));
const binaries = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
const environment = {
  PATH: `${binaries}:/usr/local/bin:/usr/bin:/bin`,
  HOME: directory,
  LANG: 'C.UTF-8',
  COREPACK_HOME: '/opt/corepack',
};
function command(name, args, extra = {}) {
  execFileSync(name, args, {
    env: { ...environment, ...extra },
    stdio: 'inherit',
    timeout: 180_000,
  });
}
const port = '55432';
const data = join(directory, 'data');
const connection = ['-h', directory, '-p', port, '-U', 'synthetic_owner'];
function url(role) {
  const value = new URL(`postgresql://${role}@localhost:${port}/revealui_review_controller_ci`);
  value.searchParams.set('host', directory);
  return value.href;
}
try {
  command(join(binaries, 'initdb'), [
    '-D', data, '-U', 'synthetic_owner',
    '--auth-local=trust', '--auth-host=reject',
    '--no-locale', '--encoding=UTF8',
  ]);
  command(join(binaries, 'pg_ctl'), [
    '-D', data, '-l', join(directory, 'postgres.log'),
    '-o', `-k ${directory} -h '' -p ${port} -c unix_socket_permissions=0700`,
    '-w', 'start',
  ]);
  command(join(binaries, 'psql'), [
    ...connection, '-X', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c',
    'CREATE ROLE "revealui-review-controller" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
  ]);
  command(join(binaries, 'createdb'), [
    ...connection, 'revealui_review_controller_ci',
  ]);
  const controllerEnvironment = {
    REVIEW_CONTROLLER_MIGRATION_DATABASE_URL: url('synthetic_owner'),
    REVIEW_CONTROLLER_TEST_RUNTIME_DATABASE_URL: url('revealui-review-controller'),
  };
  command('pnpm', ['run', 'db:migrate'], controllerEnvironment);
  command('pnpm', ['exec', 'vitest', 'run', '--config', 'vitest.postgres.config.ts'],
    controllerEnvironment);
} finally {
  try {
    if (existsSync(join(data, 'postmaster.pid'))) {
      command(join(binaries, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
command('pnpm', ['run', 'test:publisher:postgres'], {
  REVEALFLEET_PUBLISHER_TEST_POSTGRES_BIN: binaries,
});
process.stdout.write('Disposable PostgreSQL contracts passed; hosted acceptance remains held.\n');
