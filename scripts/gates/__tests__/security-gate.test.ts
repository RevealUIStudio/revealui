import { ErrorCode } from '@revealui/scripts/errors.js';
import type { ScriptResult } from '@revealui/scripts/exec.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ result: {} as ScriptResult, run: vi.fn(), save: vi.fn() }));
vi.mock('@revealui/scripts/errors.js', () => import('../../../packages/scripts/errors.js'));
vi.mock('@revealui/scripts/exec.js', () => ({ execCommand: state.run }));
vi.mock('node:fs/promises', () => ({ mkdir: vi.fn(), writeFile: state.save }));
vi.mock('@revealui/scripts/analyzers/api-security-analyzer.js', () => ({
  findApiSecurityIssues: () => [],
}));
vi.mock('@revealui/scripts/analyzers/auth-security-analyzer.js', () => ({
  findAuthSecurityIssues: () => [],
}));
vi.mock('@revealui/scripts/analyzers/code-pattern-analyzer.js', () => ({
  findCodePatternIssues: () => [],
}));
vi.mock('@revealui/scripts/analyzers/sanitizer-usage-analyzer.js', () => ({
  findSanitizerUsageIssues: () => [],
}));
vi.mock('../../utils/base.js', () => ({
  getProjectRoot: async () => '/synthetic-audit',
  createLogger: () => ({ header: vi.fn(), error: vi.fn() }),
}));

import { checkDependencyAudit, gate } from '../security-gate.js';

// pnpm10's full JSON envelope. JSON exit status counts every severity,
// including info/low, regardless of --audit-level's text-output filter.
function report(counts: Record<string, unknown> = {}) {
  return {
    actions: [],
    advisories: {},
    muted: [],
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, ...counts },
      dependencies: 1,
      devDependencies: 0,
      optionalDependencies: 0,
      totalDependencies: 1,
    },
  };
}

function result(value: unknown, exitCode = 0): ScriptResult {
  return {
    success: exitCode === 0,
    exitCode,
    processExitCode: exitCode,
    timedOut: false,
    message: 'synthetic outcome',
    stdout: JSON.stringify(value),
    stderr: '',
  };
}

beforeEach(() => {
  state.result = result(report());
  state.run.mockImplementation(async (command: string) =>
    command === 'pnpm'
      ? state.result
      : { success: true, exitCode: 0, processExitCode: 0, stdout: '', message: 'synthetic git' },
  );
  state.save.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  state.run.mockReset();
  state.save.mockReset();
});

describe('dependency audit evidence', () => {
  it.each([
    [{}, 0, 'pass'],
    [{ info: 1 }, 1, 'pass'],
    [{ low: 1 }, 1, 'pass'],
    [{ moderate: 1 }, 1, 'warn'],
    [{ high: 1 }, 1, 'fail'],
    [{ critical: 1 }, 1, 'fail'],
    [{ low: 1, moderate: 2, high: 1 }, 1, 'fail'],
  ] as const)('classifies counts %j with pnpm exit%s as %s', async (counts, code, status) => {
    state.result = result(report(counts), code);
    expect((await checkDependencyAudit('/synthetic-audit')).status).toBe(status);
    expect(state.run).toHaveBeenCalledWith('pnpm', ['audit', '--audit-level=moderate', '--json'], {
      capture: true,
      cwd: '/synthetic-audit',
    });
    expect(state.save).toHaveBeenCalledWith(
      '/synthetic-audit/.revealui/security-audit-latest.json',
      state.result.stdout,
      'utf8',
    );
  });

  it.each([
    '',
    ' ',
    'not JSON',
    '{',
    'null',
    '[]',
    '0',
    '{}',
    '{"error":{"code":"AUDIT_REGISTRY_ERROR"}}',
    '{"metadata":{"vulnerabilities":{}}}',
  ])('rejects absent/malformed evidence %j', async (stdout) => {
    state.result = { ...result(report()), stdout };
    expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
  });

  it.each(['info', 'low', 'moderate', 'high', 'critical'])(
    'requires %s count',
    async (severity) => {
      const value = report();
      Reflect.deleteProperty(value.metadata.vulnerabilities, severity);
      state.result = result(value);
      expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
    },
  );

  it.each([-1, 0.5, '0', null, true, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid count %j',
    async (count) => {
      state.result = result(report({ high: count }));
      expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
    },
  );

  it.each(['actions', 'advisories', 'muted', 'metadata'])(
    'requires report member %s',
    async (member) => {
      const value = report();
      Reflect.deleteProperty(value, member);
      state.result = result(value);
      expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
    },
  );

  it.each([
    { actions: {} },
    { advisories: [] },
    { muted: {} },
    { error: 'registry failed' },
    { actions: [null] },
    { actions: [{ action: 'update' }] },
    { advisories: { malformed: null } },
    { metadata: { ...report().metadata, totalDependencies: -1 } },
    { metadata: { ...report().metadata, vulnerabilities: [] } },
    {
      metadata: {
        ...report().metadata,
        vulnerabilities: { ...report().metadata.vulnerabilities, unknown: 1 },
      },
    },
  ])('rejects invalid report envelope %j', async (changes) => {
    state.result = result({ ...report(), ...changes });
    expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
  });

  it.each([
    { exitCode: 2, processExitCode: 2, success: false },
    { exitCode: 124, processExitCode: 0, success: false, timedOut: true },
    { processExitCode: null, signal: 'SIGTERM', success: false },
    { processExitCode: undefined },
    { simulated: true },
    { success: false },
    { timedOut: undefined },
    { processExitCode: 1 },
  ] as Partial<ScriptResult>[])(
    'rejects unsupported/incomplete process outcome %j',
    async (outcome) => {
      state.result = { ...result(report()), ...outcome };
      expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
    },
  );

  it.each([
    [{}, 1],
    [{ low: 1 }, 0],
    [{ info: 1 }, 0],
  ] as const)('rejects contradictory counts %j and exit%s', async (counts, code) => {
    state.result = result(report(counts), code);
    expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
  });

  it('does not hide a finding when report storage fails', async () => {
    state.result = result(report({ high: 1 }), 1);
    state.save.mockRejectedValue(new Error('synthetic storage failure'));
    expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
  });

  it('accepts a real-shaped advisory/action report and still blocks its high finding', async () => {
    state.result = result(
      {
        ...report({ high: 2 }),
        actions: [
          {
            action: 'update',
            module: 'synthetic-package',
            target: '2.0.0',
            resolves: [
              { id: 1, path: '.>synthetic-package', dev: false, optional: false, bundled: false },
            ],
          },
          {
            action: 'review',
            module: 'synthetic-package',
            resolves: [
              { id: 1, path: '.>synthetic-package', dev: false, optional: false, bundled: false },
            ],
          },
        ],
        advisories: {
          '1': {
            id: 1,
            module_name: 'synthetic-package',
            severity: 'high',
            patched_versions: '>=2.0.0',
            findings: [
              {
                version: '1.0.0',
                paths: ['.>synthetic-package'],
                dev: false,
                optional: false,
                bundled: false,
              },
            ],
          },
        },
      },
      1,
    );
    const check = await checkDependencyAudit('/synthetic-audit');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('Found high or critical vulnerabilities');
  });

  it('rejects advisories contradicting zero counts', async () => {
    state.result = result({
      ...report(),
      advisories: {
        '1': {
          module_name: 'synthetic-package',
          severity: 'high',
          patched_versions: '>=2.0.0',
          findings: [{ version: '1.0.0', paths: ['.>synthetic-package'] }],
        },
      },
    });
    expect((await checkDependencyAudit('/synthetic-audit')).status).toBe('fail');
  });

  it('keeps untrusted failure bodies out of verdict diagnostics', async () => {
    state.result = {
      ...result({ error: 'synthetic-private-response' }, 1),
      message: 'synthetic-private-response',
      stderr: 'synthetic-private-response',
    };
    const check = await checkDependencyAudit('/synthetic-audit');
    expect(check.status).toBe('fail');
    expect(check.detail).not.toContain('synthetic-private-response');
  });
});

describe('security CLI verdict', () => {
  it.each([false, true])('fails high vulnerabilities in JSON mode=%s', async (json) => {
    state.result = result(report({ high: 1 }), 1);
    vi.spyOn(process, 'argv', 'get').mockReturnValue([
      'node',
      'security-gate.ts',
      ...(json ? ['--json'] : []),
    ]);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await gate();
    expect(exit).toHaveBeenCalledWith(ErrorCode.VALIDATION_ERROR);
    if (json) expect(JSON.parse(String(output.mock.calls[0][0])).passed).toBe(false);
    else
      expect(output.mock.calls.some(([line]) => String(line).includes('Result: FAIL'))).toBe(true);
  });

  it('keeps a valid moderate advisory nonblocking', async () => {
    state.result = result(report({ moderate: 1 }), 1);
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'security-gate.ts', '--json']);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await gate();
    expect(exit).not.toHaveBeenCalled();
    const verdict = JSON.parse(String(output.mock.calls[0][0]));
    expect(verdict.passed).toBe(true);
    expect(
      verdict.results.find((entry: { name: string }) => entry.name === 'Dependency audit').status,
    ).toBe('warn');
  });
});
