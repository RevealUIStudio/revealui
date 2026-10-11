import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  hasCompleteReviewWorkflowAttempt,
  parseReviewCiContextLog,
  parseReviewCodeqlContextLog,
  REVIEW_CI_CONTEXT_MARKER,
  REVIEW_CI_CONTEXT_STEP,
  type ReviewCiContext,
  resolveReviewRequiredChecks,
  reviewWorkflowContextStep,
  validReviewCheckSelector,
} from '../review-receipt.js';

const sha = (c: string) => c.repeat(40);
const context: ReviewCiContext = {
  schema: 'revealfleet-review-ci-context/v1',
  repositoryId: 1,
  headRepositoryId: 1,
  pullRequest: 7,
  runId: 10,
  runAttempt: 2,
  workflowSha: sha('d'),
  baseSha: sha('b'),
  headSha: sha('a'),
  mergeSha: sha('d'),
  treeSha: sha('e'),
};
const run = {
  id: 10,
  run_attempt: 2,
  check_suite_id: 20,
  head_sha: sha('a'),
  workflow_id: 30,
  path: '.github/workflows/ci.yml',
  event: 'pull_request',
  status: 'completed',
  conclusion: 'success',
  repository: { id: 1 },
  head_repository: { id: 1 },
  executionEvidence: [{ jobId: 40, checkRunId: 50, checkSuiteId: 20, context }],
};
const check = {
  id: 50,
  name: 'CI Feedback',
  head_sha: sha('a'),
  status: 'completed',
  conclusion: 'success',
  completed_at: '2026-10-09T12:00:01Z',
  app: { id: 15368 },
  check_suite: { id: 20 },
};
const input = {
  selectors: [
    {
      name: check.name,
      appId: 15368,
      workflowId: 30,
      workflowPath: run.path,
      event: 'pull_request' as const,
    },
  ],
  checkRuns: [check],
  workflowRuns: [run],
  repositoryId: 1,
  headRepositoryId: 1,
  headSha: sha('a'),
  baseSha: sha('b'),
  pullRequest: 7,
  mergeCandidateSha: sha('d'),
  mergeCandidateTreeSha: sha('e'),
  changedFiles: ['src/change.ts'],
};
const log = `${REVIEW_CI_CONTEXT_MARKER}${JSON.stringify(context)}\n`;
describe('isolated executed CI context', () => {
  it('accepts exactly one canonical isolated record with an Actions timestamp', () => {
    expect(parseReviewCiContextLog(`2026-10-09T12:00:00.123Z ${log}`)).toEqual(context);
    expect(parseReviewCiContextLog(log)).toEqual(context);
  });
  for (const [name, raw] of Object.entries({
    missing: 'ordinary job log',
    duplicate: log + log,
    injected: `echo ${log}`,
    unknown: `${REVIEW_CI_CONTEXT_MARKER}${JSON.stringify({ ...context, extra: true })}`,
    oversized: 'x'.repeat(65537),
    malformed: `${REVIEW_CI_CONTEXT_MARKER}{invalid}`,
  })) {
    it(`rejects ${name} record`, () => expect(() => parseReviewCiContextLog(raw)).toThrow());
  }
  it('accepts exact executed base/head/merge/tree and selected check linkage', () => {
    expect(resolveReviewRequiredChecks(input)).toEqual({ ok: true, checks: [check] });
  });
  for (const field of [
    'repositoryId',
    'headRepositoryId',
    'pullRequest',
    'runId',
    'runAttempt',
    'workflowSha',
    'baseSha',
    'headSha',
    'mergeSha',
    'treeSha',
  ] as const) {
    it(`denies old, forged or mixed ${field}`, () => {
      const mixed = { ...context, [field]: typeof context[field] === 'number' ? 999 : sha('f') };
      expect(
        resolveReviewRequiredChecks({
          ...input,
          workflowRuns: [
            { ...run, executionEvidence: [{ ...run.executionEvidence[0], context: mixed }] },
          ],
        }).ok,
      ).toBe(false);
    });
  }
  it('does not accept same-head green checks when the current base advances', () => {
    expect(resolveReviewRequiredChecks({ ...input, baseSha: sha('f') }).ok).toBe(false);
  });
  it('does not accept missing context or a previous run attempt', () => {
    expect(
      resolveReviewRequiredChecks({ ...input, workflowRuns: [{ ...run, executionEvidence: [] }] })
        .ok,
    ).toBe(false);
    expect(
      resolveReviewRequiredChecks({ ...input, workflowRuns: [{ ...run, run_attempt: 3 }] }).ok,
    ).toBe(false);
  });
  it('rejects check/job/suite confusion and duplicate job records', () => {
    for (const patch of [{ checkRunId: 99 }, { checkSuiteId: 99 }]) {
      expect(
        resolveReviewRequiredChecks({
          ...input,
          workflowRuns: [
            { ...run, executionEvidence: [{ ...run.executionEvidence[0], ...patch }] },
          ],
        }).ok,
      ).toBe(false);
    }
    expect(
      resolveReviewRequiredChecks({
        ...input,
        workflowRuns: [
          { ...run, executionEvidence: [...run.executionEvidence, ...run.executionEvidence] },
        ],
      }).ok,
    ).toBe(false);
  });
  it('holds CodeQL without an authoritative producer/check relationship', () => {
    expect(
      resolveReviewRequiredChecks({ ...input, selectors: [{ name: 'CodeQL', appId: 57789 }] }),
    ).toEqual({
      ok: false,
      reason: 'receipt_external_check_execution_provenance_unsupported',
    });
  });
});
const job = {
  id: 40,
  run_id: 10,
  run_attempt: 2,
  head_sha: sha('a'),
  status: 'completed',
  conclusion: 'success',
  check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/50',
  started_at: '2026-10-09T12:00:00Z',
  completed_at: '2026-10-09T12:00:03Z',
  steps: [
    { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
    {
      number: 2,
      name: REVIEW_CI_CONTEXT_STEP,
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-10-09T12:00:01Z',
      completed_at: '2026-10-09T12:00:02Z',
    },
  ],
};
describe('authenticated Actions job metadata', () => {
  it('uses documented zero-based step position, anchored to successful job and timestamps', () => {
    expect(reviewWorkflowContextStep(job, run)).toEqual({
      jobId: 40,
      checkRunId: 50,
      stepIndex: 1,
    });
  });
  it('does not manufacture evidence from skipped jobs', () => {
    expect(reviewWorkflowContextStep({ ...job, conclusion: 'skipped' }, run)).toBeNull();
  });
  for (const patch of [
    { run_id: 99 },
    { run_attempt: 1 },
    { head_sha: sha('f') },
    { conclusion: 'failure' },
    { steps: [] },
    { steps: [...job.steps, job.steps[1]] },
    { check_run_url: 'invalid' },
    { steps: [{ ...job.steps[1], number: 1, completed_at: '2026-10-09T12:00:09Z' }] },
  ]) {
    it(`rejects malformed or unbound job ${JSON.stringify(patch)}`, () => {
      expect(() => reviewWorkflowContextStep({ ...job, ...patch }, run)).toThrow();
    });
  }
});
const require = createRequire(import.meta.url);
const { produce } = require('../../../../.github/actions/review-ci-context/context.cjs');
describe('pre-execution producer', () => {
  const env = {
    GITHUB_REPOSITORY_ID: '1',
    GITHUB_RUN_ID: '10',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_SHA: sha('d'),
    REVEALFLEET_WORKFLOW_SHA: sha('d'),
  };
  const event = {
    pull_request: { number: 7, base: { repo: { id: 1 } }, head: { repo: { id: 1 } } },
  };
  const commit = `tree ${sha('e')}\nparent ${sha('b')}\nparent ${sha('a')}\n\nmessage`;
  it('uses immutable Git parents instead of PR metadata SHA fields', () => {
    expect(
      produce(
        env,
        {
          pull_request: {
            ...event.pull_request,
            base: { sha: sha('f'), repo: { id: 1 } },
            head: { sha: sha('f'), repo: { id: 1 } },
          },
        },
        commit,
      ),
    ).toEqual(context);
  });
  it('rejects non-merge checkout, invalid IDs and foreign upstream', () => {
    expect(() => produce(env, event, `tree ${sha('e')}\nparent ${sha('b')}`)).toThrow();
    expect(() => produce({ ...env, GITHUB_RUN_ATTEMPT: '0' }, event, commit)).toThrow();
    expect(() =>
      produce(env, { pull_request: { ...event.pull_request, base: { repo: { id: 9 } } } }, commit),
    ).toThrow();
  });
});

describe('authoritative processed CodeQL analysis', () => {
  const sarifId = '47177e22-5596-11eb-80a1-c1e54ef945c6';
  const selector = {
    name: 'CodeQL',
    appId: 57789,
    workflowId: 30,
    workflowPath: run.path,
    event: 'pull_request' as const,
    codeql: {
      jobName: 'CodeQL',
      analysisKey: `${run.path}:codeql`,
      category: '/language:javascript-typescript/',
      maximumResults: 0 as const,
    },
  };
  const analysis = {
    id: 1,
    sarif_id: sarifId,
    commit_sha: context.mergeSha,
    ref: 'refs/pull/7/merge',
    analysis_key: selector.codeql.analysisKey,
    category: selector.codeql.category,
    error: '',
    warning: '',
    results_count: 0,
    rules_count: 10,
    tool: { name: 'CodeQL', version: '2.20.0' },
  };
  const execution = {
    ...run.executionEvidence[0],
    jobName: 'CodeQL',
    codeql: {
      sarifId,
      context,
      processingStatus: 'complete',
      analyses: [analysis],
    },
  };
  const external = {
    ...check,
    name: 'CodeQL',
    id: 60,
    app: { id: 57789 },
    check_suite: { id: 70 },
  };
  const candidate = {
    ...input,
    selectors: [selector],
    checkRuns: [external],
    workflowRuns: [
      {
        ...run,
        executionEvidence: [execution],
      },
    ],
  };
  it('requires protected zero-result policy and exact processed merge analysis while retaining native CodeQL green', () => {
    expect(validReviewCheckSelector(selector)).toBe(true);
    expect(resolveReviewRequiredChecks(candidate)).toEqual({ ok: true, checks: [external] });
    expect(
      resolveReviewRequiredChecks({
        ...candidate,
        checkRuns: [{ ...external, conclusion: 'failure' }],
      }).ok,
    ).toBe(false);
  });
  it('parses a trusted upload ID only with the complete immutable execution context', () => {
    expect(
      parseReviewCodeqlContextLog(
        `${REVIEW_CI_CONTEXT_MARKER}${JSON.stringify({ ...context, sarifId })}`,
      ),
    ).toEqual({ ...context, sarifId });
    expect(() => parseReviewCodeqlContextLog(log)).toThrow();
    expect(() =>
      parseReviewCodeqlContextLog(
        `${REVIEW_CI_CONTEXT_MARKER}${JSON.stringify({ ...context, sarifId: 'invalid' })}`,
      ),
    ).toThrow();
  });
  for (const patch of [
    { commit_sha: sha('f') },
    { ref: 'refs/pull/8/merge' },
    { results_count: 1 },
    { results_count: null },
    { rules_count: 0 },
    { error: 'extraction failed' },
    { warning: 'incomplete' },
    { tool: { name: 'Other', version: '1' } },
    { category: 'other' },
    { analysis_key: 'other' },
    { sarif_id: 'other' },
  ]) {
    it(`holds incomplete, stale, mixed or nonzero result ${JSON.stringify(patch)}`, () => {
      expect(
        resolveReviewRequiredChecks({
          ...candidate,
          workflowRuns: [
            {
              ...run,
              executionEvidence: [
                {
                  ...execution,
                  codeql: { ...execution.codeql, analyses: [{ ...analysis, ...patch }] },
                },
              ],
            },
          ],
        }).ok,
      ).toBe(false);
    });
  }
  it('denies missing, pending, duplicate and different-job evidence', () => {
    for (const codeql of [
      undefined,
      { ...execution.codeql, processingStatus: 'pending' },
      { ...execution.codeql, analyses: [analysis, analysis] },
      { ...execution.codeql, context: { ...context, baseSha: sha('f') } },
    ]) {
      expect(
        resolveReviewRequiredChecks({
          ...candidate,
          workflowRuns: [{ ...run, executionEvidence: [{ ...execution, codeql }] }],
        }).ok,
      ).toBe(false);
    }
    expect(
      resolveReviewRequiredChecks({
        ...candidate,
        workflowRuns: [{ ...run, executionEvidence: [{ ...execution, jobName: 'Other' }] }],
      }).ok,
    ).toBe(false);
  });
  it('rejects all workflow, local action and CodeQL config changes before receipt admission', () => {
    for (const path of [
      '.github/actions/review-ci-context/context.cjs',
      '.github/codeql/codeql-config.yml',
    ])
      expect(resolveReviewRequiredChecks({ ...candidate, changedFiles: [path] })).toEqual({
        ok: false,
        reason: 'receipt_workflow_provenance_untrusted',
      });
    expect(
      validReviewCheckSelector({ ...selector, codeql: { ...selector.codeql, maximumResults: 1 } }),
    ).toBe(false);
  });
});

describe('complete workflow attempts', () => {
  const job = (name: string, id: number) => ({ name, id, run_id: run.id, head_sha: run.head_sha });
  it('accepts a first full attempt or full rerun including all historic job names', () => {
    expect(hasCompleteReviewWorkflowAttempt([job('Build', 1)], [], run)).toBe(true);
    expect(
      hasCompleteReviewWorkflowAttempt(
        [job('Build', 3), job('CI Feedback', 4)],
        [job('Build', 1), job('CI Feedback', 2)],
        run,
      ),
    ).toBe(true);
  });
  it('denies a rerun-only summary with missing prior executing jobs and mixed scoped metadata', () => {
    expect(
      hasCompleteReviewWorkflowAttempt(
        [job('CI Feedback', 4)],
        [job('Build', 1), job('CI Feedback', 2)],
        run,
      ),
    ).toBe(false);
    expect(hasCompleteReviewWorkflowAttempt([job('Build', 1), job('Build', 2)], [], run)).toBe(
      false,
    );
    expect(
      hasCompleteReviewWorkflowAttempt(
        [job('Build', 1)],
        [{ ...job('Build', 2), run_id: 999 }],
        run,
      ),
    ).toBe(false);
    expect(
      hasCompleteReviewWorkflowAttempt(
        [job('Build', 1)],
        [{ ...job('Build', 2), head_sha: sha('f') }],
        run,
      ),
    ).toBe(false);
    expect(hasCompleteReviewWorkflowAttempt([], [], run)).toBe(false);
  });
});
