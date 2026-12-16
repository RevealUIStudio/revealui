import { describe, expect, it } from 'vitest';
import {
  READ_ONLY_CODING_TOOLS,
  resolveCodingToolInclude,
  WRITE_CAPABLE_CODING_TOOLS,
  writeCodingToolsEnabled,
} from '../coding-tool-policy.js';

const WRITE = [...WRITE_CAPABLE_CODING_TOOLS];
const READ = [...READ_ONLY_CODING_TOOLS];

function expectReadOnly(include: string[]): void {
  expect([...include].sort()).toEqual([...READ].sort());
  for (const name of WRITE) expect(include).not.toContain(name);
}

describe('coding tool policy (agent-stream tool gate)', () => {
  it('local free tier gets only the read-only set, even with the opt-in set', () => {
    expectReadOnly(resolveCodingToolInclude({ isLocalOnly: true, env: {} }));
    expectReadOnly(
      resolveCodingToolInclude({
        isLocalOnly: true,
        env: { REVEALUI_ENABLE_WRITE_CODING_TOOLS: 'true' },
      }),
    );
  });

  it('paid path with no opt-in gets only the read-only set (default deny)', () => {
    expectReadOnly(resolveCodingToolInclude({ isLocalOnly: false, env: {} }));
  });

  it('hosted deployment never exposes write or shell tools, opt-in or not', () => {
    const hostedEnvs = [
      { REVEALUI_DEPLOYMENT_MODE: 'hosted' },
      { REVEALUI_DEPLOYMENT_MODE: 'hosted', REVEALUI_ENABLE_WRITE_CODING_TOOLS: 'true' },
    ];
    for (const env of hostedEnvs) {
      const include = resolveCodingToolInclude({ isLocalOnly: false, env });
      expectReadOnly(include);
      for (const name of [
        'shell_exec',
        'git_ops',
        'test_runner',
        'lint_fix',
        'file_write',
        'file_edit',
      ]) {
        expect(include).not.toContain(name);
      }
    }
  });

  it('Vercel never exposes write or shell tools, even with the opt-in set', () => {
    const include = resolveCodingToolInclude({
      isLocalOnly: false,
      env: { VERCEL: '1', REVEALUI_ENABLE_WRITE_CODING_TOOLS: 'true' },
    });
    expectReadOnly(include);
  });

  it('opt-in must be exactly "true"', () => {
    for (const value of ['1', 'TRUE', 'yes', 'true ', '']) {
      expect(writeCodingToolsEnabled({ REVEALUI_ENABLE_WRITE_CODING_TOOLS: value })).toBe(false);
    }
  });

  it('explicit self-host opt-in off Vercel loads the full set', () => {
    const include = resolveCodingToolInclude({
      isLocalOnly: false,
      env: { REVEALUI_DEPLOYMENT_MODE: 'forge', REVEALUI_ENABLE_WRITE_CODING_TOOLS: 'true' },
    });
    for (const name of [...READ, ...WRITE]) expect(include).toContain(name);
  });

  it('always returns an explicit list (never empty, so include can not mean all)', () => {
    expect(resolveCodingToolInclude({ isLocalOnly: false, env: {} }).length).toBeGreaterThan(0);
  });
});
