import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isDirectRun, isPnpmAgent, rejectionMessage } from '../only-allow-pnpm.mjs';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../only-allow-pnpm.mjs');

function run(agent: string | undefined, scriptPath = script) {
  const env = { ...process.env };
  delete env.npm_config_user_agent;
  if (agent !== undefined) env.npm_config_user_agent = agent;
  return spawnSync(process.execPath, [scriptPath], { env, encoding: 'utf8' });
}

describe('only-allow-pnpm preinstall guard', () => {
  it('accepts a pnpm user agent', () => {
    expect(isPnpmAgent('pnpm/10.28.2 npm/? node/v24.13.0 linux x64')).toBe(true);
    expect(run('pnpm/10.28.2 npm/? node/v24.13.0 linux x64').status).toBe(0);
  });

  it('rejects npm, yarn, bun and a missing agent with a pnpm hint', () => {
    for (const agent of [
      'npm/10.9.0 node/v24.13.0',
      'yarn/4.0.0 npm/? node/v24',
      'bun/1.1.0',
      undefined,
    ]) {
      const r = run(agent);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('pnpm only');
    }
    expect(isPnpmAgent(undefined)).toBe(false);
    expect(rejectionMessage('npm/10.9.0 node/v24')).toContain('detected npm/10.9.0');
  });

  it('still rejects npm when run through a symlinked script path', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'only-allow-pnpm-'));
    try {
      const link = path.join(dir, 'guard.mjs');
      symlinkSync(script, link);
      const r = run('npm/10.9.0 node/v24.13.0', link);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('pnpm only');
      expect(run('pnpm/10.28.2 node/v24.13.0', link).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isDirectRun is false for another module and fails closed on an unresolvable path', () => {
    expect(isDirectRun(undefined)).toBe(false);
    expect(isDirectRun(fileURLToPath(import.meta.url))).toBe(false);
    expect(isDirectRun('/nonexistent/only-allow-pnpm.mjs')).toBe(true);
  });
});
