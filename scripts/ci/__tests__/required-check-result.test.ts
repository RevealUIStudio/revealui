import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluateRequiredResult } from '../required-check-result.mjs';

const script = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../required-check-result.mjs',
);

function decide(
  input: Parameters<typeof evaluateRequiredResult>[0],
): ReturnType<typeof evaluateRequiredResult> {
  return evaluateRequiredResult(input);
}

const base = {
  check: 'unit',
  changes: 'success',
  fullSuite: 'true',
  result: 'success',
  eventName: 'pull_request',
  ref: 'refs/pull/1/merge',
  baseRef: 'test',
};

describe('evaluateRequiredResult', () => {
  it('passes a green standard check', () => {
    expect(decide(base).ok).toBe(true);
  });

  it('passes a skipped standard check only when the suite was not scheduled', () => {
    expect(decide({ ...base, result: 'skipped', fullSuite: 'false' }).ok).toBe(true);
    expect(decide({ ...base, result: 'skipped', fullSuite: 'true' }).ok).toBe(false);
  });

  it('fails when the classifier job did not succeed', () => {
    expect(decide({ ...base, changes: 'failure' }).ok).toBe(false);
  });

  it('allows a skipped integration run on push to test', () => {
    const decision = decide({
      ...base,
      check: 'integration',
      result: 'skipped',
      fullSuite: 'true',
      eventName: 'push',
      ref: 'refs/heads/test',
    });
    expect(decision.ok).toBe(true);
  });

  it('rejects a skipped integration run on a full pull request suite', () => {
    const decision = decide({
      ...base,
      check: 'integration',
      result: 'skipped',
      fullSuite: 'true',
      eventName: 'pull_request',
    });
    expect(decision.ok).toBe(false);
  });

  it('allows skipped coverage off main and rejects it on main', () => {
    expect(
      decide({
        ...base,
        check: 'coverage',
        result: 'skipped',
        fullSuite: 'true',
        ref: 'refs/heads/test',
        baseRef: 'test',
      }).ok,
    ).toBe(true);
    expect(
      decide({
        ...base,
        check: 'coverage',
        result: 'skipped',
        fullSuite: 'true',
        ref: 'refs/heads/main',
        baseRef: '',
      }).ok,
    ).toBe(false);
  });

  it('passes docker when the matrix succeeded or was skipped', () => {
    expect(decide({ ...base, check: 'docker', result: 'success' }).ok).toBe(true);
    expect(decide({ ...base, check: 'docker', result: 'skipped', changes: 'failure' }).ok).toBe(
      true,
    );
    expect(decide({ ...base, check: 'docker', result: 'failure' }).ok).toBe(false);
  });

  it('requires Integration Tests and Coverage on a proven promotion', () => {
    const promotion = {
      ...base,
      fullSuite: 'false',
      promotionProven: 'true',
      eventName: 'pull_request',
      ref: 'refs/pull/9/merge',
      baseRef: 'main',
    };
    expect(decide({ ...promotion, check: 'integration', result: 'skipped' }).ok).toBe(false);
    expect(decide({ ...promotion, check: 'coverage', result: 'skipped' }).ok).toBe(false);
    expect(decide({ ...promotion, check: 'integration', result: 'success' }).ok).toBe(true);
    expect(decide({ ...promotion, check: 'coverage', result: 'success' }).ok).toBe(true);
    // The push-proven suites may stay skipped on that promotion.
    expect(decide({ ...promotion, check: 'unit', result: 'skipped' }).ok).toBe(true);
    // Without proof the old rule holds: an unscheduled skip is fine.
    expect(
      decide({ ...promotion, promotionProven: 'false', check: 'integration', result: 'skipped' })
        .ok,
    ).toBe(true);
  });

  it('rejects an unknown check id', () => {
    expect(decide({ ...base, check: 'exit-zero' }).ok).toBe(false);
  });
});

describe('required-check-result CLI', () => {
  it('exits 0 for a green unit result', () => {
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CHECK: 'unit',
        CHANGES: 'success',
        FULL_SUITE: 'true',
        RESULT: 'success',
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Unit Tests green');
  });
});

describe('per-suite flag', () => {
  const standard = ['unit', 'build', 'migrations', 'e2e-smoke', 'e2e-accessibility', 'e2e-visual'];

  it('passes a skipped standard check only when its own flag is exactly false', () => {
    for (const check of standard) {
      expect(
        decide({ ...base, check, result: 'skipped', fullSuite: 'true', suiteFlag: 'false' }).ok,
      ).toBe(true);
      expect(
        decide({ ...base, check, result: 'skipped', fullSuite: 'false', suiteFlag: 'true' }).ok,
      ).toBe(false);
    }
  });

  it('fails closed on a skipped check when the flag is missing or unexpected', () => {
    for (const check of [...standard, 'integration', 'coverage']) {
      for (const suiteFlag of ['', 'FALSE', 'False', '0', 'no', 'null', 'undefined']) {
        expect(
          decide({
            ...base,
            check,
            result: 'skipped',
            fullSuite: 'false',
            suiteFlag,
            ref: 'refs/heads/main',
            baseRef: 'main',
          }).ok,
        ).toBe(false);
      }
    }
  });

  it('still passes a green check when the flag is missing or unexpected', () => {
    expect(decide({ ...base, result: 'success', suiteFlag: '' }).ok).toBe(true);
    expect(decide({ ...base, result: 'success', suiteFlag: 'maybe' }).ok).toBe(true);
  });

  it('fails a skipped check when the changes job did not succeed, even with flag false', () => {
    expect(decide({ ...base, changes: 'failure', result: 'skipped', suiteFlag: 'false' }).ok).toBe(
      false,
    );
    expect(decide({ ...base, changes: 'skipped', result: 'skipped', suiteFlag: 'false' }).ok).toBe(
      false,
    );
  });

  it('fails a failed or cancelled suite regardless of the flag', () => {
    expect(decide({ ...base, result: 'failure', suiteFlag: 'false' }).ok).toBe(false);
    expect(decide({ ...base, result: 'cancelled', suiteFlag: 'false' }).ok).toBe(false);
  });

  it('passes skipped integration and coverage for scripts/validate only off their schedule', () => {
    expect(
      decide({
        ...base,
        check: 'integration',
        result: 'skipped',
        fullSuite: 'true',
        suiteFlag: 'false',
        eventName: 'pull_request',
      }).ok,
    ).toBe(true);
    expect(
      decide({
        ...base,
        check: 'integration',
        result: 'skipped',
        fullSuite: 'true',
        suiteFlag: 'true',
        eventName: 'pull_request',
      }).ok,
    ).toBe(false);
  });

  it('requires Integration Tests and Coverage on a proven promotion even when the flag is false', () => {
    const promotion = {
      ...base,
      fullSuite: 'false',
      suiteFlag: 'false',
      promotionProven: 'true',
      eventName: 'pull_request',
      ref: 'refs/pull/9/merge',
      baseRef: 'main',
    };
    expect(decide({ ...promotion, check: 'integration', result: 'skipped' }).ok).toBe(false);
    expect(decide({ ...promotion, check: 'coverage', result: 'skipped' }).ok).toBe(false);
    expect(decide({ ...promotion, check: 'unit', result: 'skipped' }).ok).toBe(true);
  });

  it('allows skipped integration on push to test when the flag is true', () => {
    expect(
      decide({
        ...base,
        check: 'integration',
        result: 'skipped',
        suiteFlag: 'true',
        eventName: 'push',
        ref: 'refs/heads/test',
      }).ok,
    ).toBe(true);
  });

  it('reads SUITE_FLAG from the environment and treats an unset variable as legacy', () => {
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          CHECK: 'unit',
          CHANGES: 'success',
          RESULT: 'skipped',
          ...env,
        },
      }).status;
    expect(run({ FULL_SUITE: 'false' })).toBe(0);
    expect(run({ FULL_SUITE: 'true', SUITE_FLAG: 'false' })).toBe(0);
    expect(run({ FULL_SUITE: 'false', SUITE_FLAG: 'true' })).toBe(1);
    expect(run({ FULL_SUITE: 'false', SUITE_FLAG: '' })).toBe(1);
  });
});
