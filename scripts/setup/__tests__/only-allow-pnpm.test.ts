import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isPnpmAgent, rejectionMessage } from '../only-allow-pnpm.mjs';

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../only-allow-pnpm.mjs');

function run(agent: string | undefined) {
  const env = { ...process.env };
  delete env.npm_config_user_agent;
  if (agent !== undefined) env.npm_config_user_agent = agent;
  return spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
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
});
