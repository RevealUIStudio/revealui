import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  plugin: true,
  execCommand:
    vi.fn<
      (
        command: string,
        args: string[],
        options?: { cwd?: string; capture?: boolean; env?: Record<string, string> },
      ) => Promise<{ success: boolean }>
    >(),
}));

vi.mock('@revealui/scripts/errors.js', () => ({
  ErrorCode: { SUCCESS: 0, CONFIG_ERROR: 2, EXECUTION_ERROR: 3 },
}));

vi.mock('@revealui/scripts/index.js', () => ({
  commandExists: async (name: string) => name === 'docker' || name === 'docker-compose',
  createLogger: () => ({
    info: () => {},
    error: () => {},
    warning: () => {},
    success: () => {},
    header: () => {},
  }),
  execCommand: mocks.execCommand,
  getProjectRoot: async () => '/tmp/revealui-test-database-mock-root',
  waitFor: async (condition: () => Promise<boolean>) => condition(),
}));

import { ensureTestDatabase } from '../test-database.js';

const base = 'infrastructure/docker-compose/services/test.yml';
const local = 'infrastructure/docker-compose/services/test.localhost.yml';
const root = '/tmp/revealui-test-database-mock-root';

describe('ensureTestDatabase Compose commands', () => {
  beforeEach(() => {
    for (const name of [
      'TEST_DATABASE_URL',
      'POSTGRES_URL',
      'DATABASE_URL',
      'TEST_POSTGRES_USER',
      'TEST_POSTGRES_DB',
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv('TEST_POSTGRES_PASSWORD', 'generated-for-this-test');
    mocks.execCommand.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { name: 'docker compose', plugin: true, command: 'docker', prefix: ['compose'] },
    { name: 'docker-compose', plugin: false, command: 'docker-compose', prefix: [] as string[] },
  ])('passes exact arguments for $name', async ({ plugin, command, prefix }) => {
    const up = [...prefix, '-f', base, '-f', local, 'up', '-d'];
    const ready = [
      ...prefix,
      '-f',
      base,
      '-f',
      local,
      'exec',
      '-T',
      'postgres-test',
      'pg_isready',
      '-U',
      'test',
    ];
    const dbEnv = {
      TEST_POSTGRES_USER: 'test',
      TEST_POSTGRES_PASSWORD: 'generated-for-this-test',
      TEST_POSTGRES_DB: 'test_revealui',
    };
    const url = 'postgresql://test:generated-for-this-test@127.0.0.1:5433/test_revealui';
    const migration = ['--filter', '@revealui/db', 'db:migrate'];

    mocks.execCommand.mockImplementation(async (cmd, args, options) => {
      if (cmd === 'docker' && args.length === 2 && args[0] === 'compose' && args[1] === 'version') {
        expect(options).toEqual({ capture: true });
        return { success: plugin };
      }
      if (cmd === 'pnpm') {
        expect(args).toEqual(migration);
        expect(options).toEqual({ cwd: root, env: { POSTGRES_URL: url, DATABASE_URL: url } });
        return { success: true };
      }
      expect(cmd).toBe(command);
      if (args.includes('pg_isready')) {
        expect(args).toEqual(ready);
        expect(options).toEqual({ cwd: root, capture: true, env: dbEnv });
      } else {
        expect(args).toEqual(up);
        expect(options).toEqual({ cwd: root, env: dbEnv });
      }
      return { success: true };
    });

    const result = await ensureTestDatabase();

    expect(mocks.execCommand.mock.calls).toEqual([
      ['docker', ['compose', 'version'], { capture: true }],
      [command, up, { cwd: root, env: dbEnv }],
      [command, ready, { cwd: root, capture: true, env: dbEnv }],
      ['pnpm', migration, { cwd: root, env: { POSTGRES_URL: url, DATABASE_URL: url } }],
    ]);
    expect(result).toEqual({ url, usedDocker: true, migrated: true, seeded: false });
  });
});
