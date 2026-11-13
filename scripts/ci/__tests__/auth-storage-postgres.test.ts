import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { assertPostgresTestsPassed } from '../auth-storage-postgres.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const suitePath = resolve(root, 'packages/auth/src/__tests__/database-storage.postgres.test.ts');

function report(statuses: string[]) {
  return {
    success: true,
    testResults: [{ name: suitePath, assertionResults: statuses.map((status) => ({ status })) }],
  };
}

describe('required PostgreSQL lane', () => {
  it('accepts only an executed, fully passing concurrency suite', () => {
    expect(assertPostgresTestsPassed(report(['passed', 'passed']))).toBe(2);
  });

  it.each(['pending', 'skipped', 'todo', 'failed', 'disabled'])(
    'rejects %s tests, even with process success',
    (status) => {
      expect(() => assertPostgresTestsPassed(report([status]))).toThrow();
      expect(() => assertPostgresTestsPassed(report(['passed', status]))).toThrow();
    },
  );

  it('rejects empty, failed, malformed, or wrong-file reports', () => {
    for (const candidate of [
      null,
      {},
      { success: true, testResults: [] },
      report([]),
      { ...report(['passed']), success: false },
      {
        success: true,
        testResults: [{ name: '/unrelated.test.ts', assertionResults: [{ status: 'passed' }] }],
      },
    ]) {
      expect(() => assertPostgresTestsPassed(candidate)).toThrow();
    }
  });

  it('fails the public command without explicit database configuration', () => {
    const env = { ...process.env };
    delete env.AUTH_STORAGE_TEST_DATABASE_URL;
    // Application URLs must never be accepted as an integration-test fallback.
    env.DATABASE_URL = 'postgresql://invalid.example/never-connect';
    env.POSTGRES_URL = env.DATABASE_URL;
    const result = spawnSync('pnpm', ['--filter', '@revealui/auth', 'test:postgres'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('AUTH_STORAGE_TEST_DATABASE_URL is required');
    expect(result.stdout).not.toContain('Test Files');
  }, 30_000);

  it('wires an unconditional hard-fail job to the disposable database and strict runner', () => {
    const workflow = parse(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8'));
    expect(workflow.on.pull_request.branches).toEqual(['main', 'test']);
    expect(workflow.on.push.branches).toEqual(['main', 'test']);
    expect(workflow.on.pull_request.paths).toBeUndefined();
    expect(workflow.on.push.paths).toBeUndefined();
    const job = workflow.jobs['auth-storage-postgres'];
    expect(job.if).toBeUndefined();
    expect(job.needs).toBe('ensure-ci-images');
    expect(job.services.postgres.image).toBe('ghcr.io/revealuistudio/postgres:18');
    const mirror = workflow.jobs['ensure-ci-images'];
    expect(mirror.if).toBeUndefined();
    expect(mirror.steps.at(-1).run).toContain('mirror "postgres:18"');
    const refresh = parse(
      readFileSync(resolve(root, '.github/workflows/mirror-ci-images.yml'), 'utf8'),
    );
    expect(refresh.jobs.mirror.steps.at(-1).run).toContain('mirror "postgres:18"');
    expect(job['continue-on-error']).toBeUndefined();
    expect(job.services.postgres.env.POSTGRES_DB).toBe('revealui_auth_storage_test');
    const step = job.steps.find(
      (entry: { run?: string }) => entry.run === 'pnpm --filter @revealui/auth test:postgres',
    );
    expect(step).toBeDefined();
    expect(step.if).toBeUndefined();
    expect(step['continue-on-error']).toBeUndefined();
    const url = new URL(step.env.AUTH_STORAGE_TEST_DATABASE_URL);
    expect(url.hostname).toBe('127.0.0.1');
    expect(url.pathname).toBe('/revealui_auth_storage_test');
    expect(url.search).toBe('');
  });
  it.each(['failure', 'skipped', 'cancelled'])(
    'makes the existing Integration Tests check fail when PostgreSQL is %s',
    (status) => {
      const workflow = parse(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8'));
      const job = workflow.jobs['test-integration-result'];
      expect(job.needs).toContain('auth-storage-postgres');
      expect(job.if).toBe('always()');
      const step = job.steps[0];
      expect(step.env.AUTH_RESULT).toBe('$' + '{{ needs.auth-storage-postgres.result }}');
      const result = spawnSync('bash', ['-c', step.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          CHANGES: 'success',
          FULL_SUITE: 'false',
          RESULT: 'skipped',
          EVENT_NAME: 'pull_request',
          REF: 'refs/pull/1/merge',
          AUTH_RESULT: status,
        },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Auth Storage PostgreSQL result');
    },
  );

  it('keeps the existing cheap-path policy after PostgreSQL succeeds', () => {
    const workflow = parse(readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8'));
    const result = spawnSync(
      'bash',
      ['-c', workflow.jobs['test-integration-result'].steps[0].run],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          CHANGES: 'success',
          FULL_SUITE: 'false',
          RESULT: 'skipped',
          EVENT_NAME: 'pull_request',
          REF: 'refs/pull/1/merge',
          AUTH_RESULT: 'success',
        },
      },
    );
    expect(result.status).toBe(0);
  });
});
