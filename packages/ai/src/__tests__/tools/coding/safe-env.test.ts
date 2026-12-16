import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSafeEnv } from '../../../tools/coding/safe-env.js';
import { configureSafety, validateCommand } from '../../../tools/coding/safety.js';
import { shellExecTool } from '../../../tools/coding/shell-exec.js';

const ROOT = join(process.cwd(), 'tmp-test-safe-env');

const SECRETS = {
  DATABASE_URL: 'postgres://user:pw@db.example.invalid/app',
  POSTGRES_URL: 'postgres://user:pw@db.example.invalid/app2',
  STRIPE_SECRET_KEY: 'sk_test_not_a_real_key',
  REVEALUI_AUDIT_SIGNING_KEY: 'not-a-real-signing-key',
  REVEALUI_SIGNER_INVOKE_SECRET: 'not-a-real-secret',
  GOOGLE_PRIVATE_KEY: 'not-a-real-private-key',
};

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  configureSafety({ projectRoot: ROOT });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe('buildSafeEnv', () => {
  it('drops everything outside the allowlist', () => {
    const env = buildSafeEnv({}, { ...SECRETS, PATH: '/usr/bin', HOME: '/home/x', LANG: 'C' });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/x');
    expect(env.LANG).toBe('C');
    for (const name of Object.keys(SECRETS)) expect(env[name]).toBeUndefined();
  });

  it('applies explicit overrides', () => {
    const env = buildSafeEnv({ CI: 'true', FORCE_COLOR: '0' }, { PATH: '/usr/bin' });
    expect(env.CI).toBe('true');
    expect(env.FORCE_COLOR).toBe('0');
  });

  it('passthrough list admits plain names but refuses secret-looking ones', () => {
    const env = buildSafeEnv(
      {},
      {
        ...SECRETS,
        REVEALUI_CODING_ENV_PASSTHROUGH: 'MY_TOOL_MODE,DATABASE_URL,STRIPE_SECRET_KEY,bad name',
        MY_TOOL_MODE: 'fast',
      },
    );
    expect(env.MY_TOOL_MODE).toBe('fast');
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.STRIPE_SECRET_KEY).toBeUndefined();
  });
});

describe('shell_exec child environment', () => {
  it('has no DATABASE_URL or STRIPE_SECRET_KEY even when set in process.env', async () => {
    for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
    const probe = 'node -e "console.log(JSON.stringify(Object.keys(process.env)))"';
    const result = await shellExecTool.execute({ command: probe });
    expect(result.success).toBe(true);
    const keys = JSON.parse(
      (result.data as { output: string }).output.split('\n').pop() ?? '[]',
    ) as string[];
    for (const name of Object.keys(SECRETS)) expect(keys).not.toContain(name);
    expect(keys).toContain('PATH');
    expect(keys).toContain('CI');
  });

  it('does not leak secret values through the output either', async () => {
    for (const [name, value] of Object.entries(SECRETS)) vi.stubEnv(name, value);
    const result = await shellExecTool.execute({
      command: 'node -e "console.log(JSON.stringify(process.env))"',
    });
    const text = JSON.stringify(result);
    for (const value of Object.values(SECRETS)) expect(text).not.toContain(value);
  });
});

describe('command denylist: environment disclosure (defense in depth)', () => {
  const config = { projectRoot: ROOT };
  const denied = [
    'env',
    'env | sort',
    'echo hi; env',
    'true && env',
    'printenv',
    'printenv DATABASE_URL',
    '/usr/bin/printenv',
    'export',
    'export -p',
    'set',
    'echo x; set | grep KEY',
    'cat /proc/self/environ',
    'tr "\\0" "\\n" < /proc/1/environ',
    'strings /proc/12/environ',
  ];
  for (const command of denied) {
    it(`denies: ${command}`, () => {
      expect(validateCommand(command, config).safe).toBe(false);
    });
  }

  const allowed = [
    'echo hello',
    'node -v',
    'git status',
    'pnpm run build',
    'NODE_ENV=production node app.js',
    'ls -la',
    'cat package.json',
  ];
  for (const command of allowed) {
    it(`still allows: ${command}`, () => {
      expect(validateCommand(command, config).safe).toBe(true);
    });
  }
});
