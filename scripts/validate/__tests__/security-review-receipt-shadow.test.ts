import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';

const { evaluateReceiptShadowForPr, verifyReceiptShadow } = require('../security-review-gate.cjs');
const gates = require('../../../packages/harnesses/dist/gates/index.cjs');

const sha = (letter: string) => letter.repeat(40);
const digest = (letter: string) => letter.repeat(64);
const now = new Date('2026-10-07T12:00:00.000Z');

function fixture(
  overrides: Record<string, unknown> = {},
  headRepository = { id: 1234, fullName: 'RevealUIStudio/revealui' },
  reviewSystem = 'openai-api-trusted-reviewer-app',
  classifierVersion = gates.SECURITY_SNAPSHOT_CLASSIFIER_VERSION,
) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const currentCheckRun = {
    name: 'CI / test',
    app: { id: 20 },
    head_sha: sha('a'),
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-10-07T11:45:00.000Z',
    id: 101,
    check_suite: { id: 201 },
  };
  const securityCheckRuns = [
    { name: 'CodeQL', app: { id: 57789 }, id: 102, suite: 202 },
    { name: 'Security Gate', app: { id: 15368 }, id: 103, suite: 203 },
    { name: 'Dependency Review', app: { id: 15368 }, id: 104, suite: 203 },
    { name: 'Secret Scanning (Gitleaks)', app: { id: 15368 }, id: 105, suite: 203 },
  ].map(({ suite, ...run }) => ({
    ...run,
    head_sha: sha('a'),
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-10-07T11:45:00.000Z',
    check_suite: { id: suite },
  }));
  const requiredChecks = [
    { name: 'CI / test', appId: 20 },
    ...['Security Gate', 'Dependency Review', 'Secret Scanning (Gitleaks)'].map((name) => ({
      name,
      appId: 15368,
      workflowId: 401,
      workflowPath: '.github/workflows/security.yml',
      event: 'pull_request',
    })),
    { name: 'CodeQL', appId: 57789 },
  ];
  const workflowRuns = [
    {
      id: 301,
      check_suite_id: 203,
      head_sha: sha('a'),
      workflow_id: 401,
      path: '.github/workflows/security.yml',
      event: 'pull_request',
      status: 'completed',
      conclusion: 'success',
      repository: { id: 1234 },
      head_repository: { id: headRepository.id },
      run_attempt: 1,
      executionEvidence: [103, 104, 105].map((id) => ({
        jobId: id + 1000,
        checkRunId: id,
        checkSuiteId: 203,
        context: {
          schema: 'revealfleet-review-ci-context/v1',
          repositoryId: 1234,
          headRepositoryId: headRepository.id,
          pullRequest: 3076,
          runId: 301,
          runAttempt: 1,
          workflowSha: sha('e'),
          baseSha: sha('c'),
          headSha: sha('a'),
          mergeSha: sha('e'),
          treeSha: sha('e'),
        },
      })),
    },
  ];
  const context = {
    repositoryId: 1234,
    headRepositoryId: headRepository.id,
    headRepositoryFullName: headRepository.fullName,
    repositoryFullName: 'RevealUIStudio/revealui',
    pullRequest: 3076,
    headSha: sha('a'),
    headTreeSha: sha('b'),
    baseSha: sha('c'),
    baseTreeSha: sha('d'),
    mergeCandidateTreeSha: sha('e'),
    manifestSha256: digest('f'),
    policyVersion: 'receipt-policy-v1',
    classifierVersion,
    requiredChecks: requiredChecks.map((selector) => {
      const run = [currentCheckRun, ...securityCheckRuns].find(
        (item) => item.name === selector.name && item.app.id === selector.appId,
      );
      if (!run) throw new Error(`missing fixture check ${selector.name}`);
      return {
        ...selector,
        checkRunId: run.id,
        checkSuiteId: run.check_suite.id,
      };
    }),
    minimumIndependentReviews: 1,
    maxReceiptLifetimeMs: 60 * 60_000,
    now,
  };
  const envelope = gates.signReviewReceipt({
    keyId: 'review-controller-2026-01',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    expected: context,
    receipt: {
      schema: gates.REVIEW_RECEIPT_SCHEMA,
      receiptId: `receipt-${digest('1')}`,
      issuedAt: '2026-10-07T11:30:00.000Z',
      expiresAt: '2026-10-07T12:30:00.000Z',
      repository: { id: context.repositoryId, fullName: context.repositoryFullName },
      pullRequest: context.pullRequest,
      head: {
        sha: context.headSha,
        treeSha: context.headTreeSha,
        repository: { id: context.headRepositoryId, fullName: context.headRepositoryFullName },
      },
      base: { sha: context.baseSha, treeSha: context.baseTreeSha },
      mergeCandidate: { treeSha: context.mergeCandidateTreeSha },
      manifest: { sha256: context.manifestSha256, fileCount: 1 },
      policy: {
        version: context.policyVersion,
        classifierVersion: context.classifierVersion,
      },
      reviews: [
        {
          reviewerId: 'github-user:900',
          system: reviewSystem,
          executionId: 'github-review:500',
          evidenceSha256: gates.reviewReceiptReviewEvidenceSha256({
            reviewId: 500,
            reviewerId: 900,
            reviewerLogin: 'revealui-reviewer[bot]',
            headSha: context.headSha,
            submittedAt: '2026-10-07T11:30:00.000Z',
            bodySha256: createHash('sha256').update('Clean.').digest('hex'),
          }),
          revisionSha: context.headSha,
          verdict: 'approve',
          criticalFindings: 0,
          highFindings: 0,
        },
      ],
      checks: [
        ...[currentCheckRun, ...securityCheckRuns].map((run) => ({
          name: run.name,
          appId: run.app.id,
          checkRunId: run.id,
          checkSuiteId: run.check_suite.id,
          conclusion: 'success' as const,
          evidenceSha256: gates.reviewReceiptCheckEvidenceSha256({
            name: run.name,
            appId: run.app.id,
            checkRunId: run.id,
            checkSuiteId: run.check_suite.id,
            headSha: run.head_sha,
            status: run.status,
            conclusion: run.conclusion,
            completedAt: run.completed_at,
          }),
        })),
      ],
      decision: 'approve',
    },
  });
  const input = {
    receiptCheckRun: {
      name: 'RevealUI Receipt',
      app: { id: 30 },
      head_sha: context.headSha,
      status: 'completed',
      conclusion: 'success',
      external_id: 'pr-1234-3076',
      output: {
        summary: `Receipt verified by controller.\n\n<!-- revealui-review-receipt:v1 -->\n${gates.canonicalReviewReceiptEnvelope(envelope)}`,
      },
    },
    currentReviews: [
      {
        id: 500,
        user: { id: 900, login: 'revealui-reviewer[bot]', type: 'Bot' },
        commit_id: context.headSha,
        state: 'APPROVED',
        body: 'Clean.',
        submitted_at: '2026-10-07T11:30:00.000Z',
        inlineComments: [],
      },
    ],
    controllerAppId: 30,
    repositoryId: context.repositoryId,
    headRepositoryId: context.headRepositoryId,
    headRepositoryFullName: context.headRepositoryFullName,
    repositoryFullName: context.repositoryFullName,
    pullRequest: context.pullRequest,
    headSha: context.headSha,
    headTreeSha: context.headTreeSha,
    baseSha: context.baseSha,
    baseTreeSha: context.baseTreeSha,
    mergeCandidateTreeSha: context.mergeCandidateTreeSha,
    mergeCandidateSha: sha('e'),
    requiredChecks,
    currentCheckRuns: [currentCheckRun, ...securityCheckRuns],
    workflowRuns,
    changedFiles: ['packages/security/src/new.ts'],
    trustedKeys: { 'review-controller-2026-01': publicKey.export({ type: 'spki', format: 'pem' }) },
    policyVersion: context.policyVersion,
    maxLifetimeMs: context.maxReceiptLifetimeMs,
    sensitive: true,
    now,
    ...overrides,
  };
  return {
    input,
    context,
    receiptCheckRun: input.receiptCheckRun,
    currentCheckRuns: input.currentCheckRuns,
  };
}

function enableProcessedCodeql(input: ReturnType<typeof fixture>['input']) {
  const selector = input.requiredChecks.find((item) => item.appId === 57789);
  Object.assign(selector ?? {}, {
    workflowId: 401,
    workflowPath: '.github/workflows/security.yml',
    event: 'pull_request',
    codeql: {
      jobName: 'CodeQL',
      analysisKey: '.github/workflows/security.yml:codeql',
      category: '/language:javascript-typescript/',
      maximumResults: 0,
    },
  });
  const first = input.workflowRuns[0].executionEvidence[0];
  const execution = {
    ...first,
    jobId: 1106,
    checkRunId: 106,
    jobName: 'CodeQL',
    codeql: {
      sarifId: '47177e22-5596-11eb-80a1-c1e54ef945c6',
      context: first.context,
      processingStatus: 'complete',
      analyses: [
        {
          id: 701,
          sarif_id: '47177e22-5596-11eb-80a1-c1e54ef945c6',
          commit_sha: sha('e'),
          ref: 'refs/pull/3076/merge',
          analysis_key: '.github/workflows/security.yml:codeql',
          category: '/language:javascript-typescript/',
          results_count: 0,
          rules_count: 10,
          error: '',
          warning: '',
          tool: { name: 'CodeQL', version: '2.20.0' },
        },
      ],
    },
  };
  input.workflowRuns[0].executionEvidence.push(execution);
  input.currentCheckRuns.push({
    ...input.currentCheckRuns[1],
    id: 106,
    app: { id: 15368 },
    check_suite: { id: 203 },
  });
  return execution;
}

describe('security review receipt shadow verification', () => {
  it('rejects a signed receipt using the older path-only classifier contract', () => {
    const { input } = fixture({}, undefined, undefined, gates.SECURITY_PATH_CLASSIFIER_VERSION);
    enableProcessedCodeql(input);
    expect(verifyReceiptShadow(input)).toMatchObject({
      ok: false,
      reason: 'stale-or-wrong-context',
    });
  });

  it('rejects a valid controller signature over legacy subscription approval without trusted private review quality', () => {
    const { input } = fixture({}, undefined, 'openai-codex-subscription');
    expect(verifyReceiptShadow(input)).toMatchObject({
      ok: false,
      reason: 'receipt_native_review_binding_missing',
    });
  });
  it('holds an otherwise exact receipt until external CodeQL execution linkage is supported', () => {
    const { input } = fixture();
    expect(verifyReceiptShadow(input)).toMatchObject({
      ok: false,
      reason: 'receipt_external_check_execution_provenance_unsupported',
    });
  });

  it('accepts complete current execution plus processed zero-result CodeQL, independently retaining the native guard', () => {
    const { input } = fixture();
    const codeql = enableProcessedCodeql(input);
    expect(verifyReceiptShadow(input)).toMatchObject({ ok: true });
    codeql.codeql.analyses[0].results_count = 1;
    expect(verifyReceiptShadow(input)).toMatchObject({
      ok: false,
      reason: 'receipt_codeql_processed_analysis_missing_or_nonzero',
    });
  });

  it('ignores an untrusted same-name Actions check but holds on a newer trusted run', () => {
    const { input } = fixture();
    const forged = {
      ...input.currentCheckRuns.find((run) => run.name === 'Security Gate'),
      id: 900,
      check_suite: { id: 900 },
    };
    expect(
      verifyReceiptShadow({
        ...input,
        currentCheckRuns: [...input.currentCheckRuns, forged],
      }),
    ).toMatchObject({
      ok: false,
      reason: 'receipt_external_check_execution_provenance_unsupported',
    });
    expect(
      verifyReceiptShadow({
        ...input,
        workflowRuns: [
          ...input.workflowRuns,
          {
            ...input.workflowRuns[0],
            id: 302,
            check_suite_id: 900,
          },
        ],
        currentCheckRuns: [...input.currentCheckRuns, forged],
      }),
    ).toMatchObject({ ok: false, reason: 'receipt_executed_ci_context_mismatch' });
  });

  it('holds when the PR changes workflow definitions or the trusted run disappears', () => {
    const { input } = fixture();
    expect(
      verifyReceiptShadow({
        ...input,
        changedFiles: ['.github/workflows/security.yml'],
      }),
    ).toMatchObject({ ok: false, reason: 'receipt_workflow_provenance_untrusted' });
    expect(
      verifyReceiptShadow({
        ...input,
        workflowRuns: [],
      }),
    ).toMatchObject({ ok: false, reason: 'receipt_required_workflow_run_missing' });
  });

  it.each([
    ['wrong controller App', { controllerAppId: 31 }],
    ['stale base', { baseSha: sha('9') }],
    [
      'failed required check',
      {
        currentCheckRuns: [
          {
            name: 'CI / test',
            app: { id: 20 },
            head_sha: sha('a'),
            status: 'completed',
            conclusion: 'failure',
            id: 101,
            check_suite: { id: 201 },
          },
        ],
      },
    ],
    [
      'a rerun of the same check identity',
      {
        currentCheckRuns: [
          {
            name: 'CI / test',
            app: { id: 20 },
            head_sha: sha('a'),
            status: 'completed',
            conclusion: 'success',
            completed_at: '2026-10-07T11:50:00.000Z',
            id: 101,
            check_suite: { id: 201 },
          },
        ],
      },
    ],
  ])('rejects %s', (_label, overrides) => {
    const { input } = fixture(overrides as Record<string, unknown>);
    expect(verifyReceiptShadow(input).ok).toBe(false);
  });

  it.each(
    [
      { id: 1234, fullName: 'RevealUIStudio/revealui' },
      { id: 4321, fullName: 'approved-publisher/revealui' },
    ].flatMap((headRepository) =>
      [
        { label: 'ready', fresh: {}, status: 'verified' },
        { label: 'draft', fresh: { draft: true }, status: 'ineligible' },
        { label: 'closed', fresh: { state: 'closed' }, status: 'ineligible' },
        { label: 'merged', fresh: { merged_at: '2026-10-07T12:00:00Z' }, status: 'ineligible' },
        { label: 'not mergeable', fresh: { mergeable: false }, status: 'ineligible' },
      ].map((transition) => ({ headRepository, ...transition })),
    ),
  )(
    'rechecks $label readiness for $headRepository.fullName',
    ({ headRepository, fresh, status }) => {
      const { input, context, receiptCheckRun, currentCheckRuns } = fixture({}, headRepository);
      const codeql = enableProcessedCodeql(input);
      let prReads = 0;
      const ghImpl = (args: string[]) => {
        const endpoint = args[1] ?? '';
        if (endpoint.includes('/files?'))
          return JSON.stringify([[{ filename: 'packages/security/src/new.ts' }]]);
        if (endpoint.endsWith('/pulls/3076')) {
          prReads++;
          return JSON.stringify({
            number: 3076,
            changed_files: 1,
            state: 'open',
            draft: false,
            mergeable: true,
            merged_at: null,
            merge_commit_sha: sha('e'),
            ...(prReads === 3 ? fresh : {}),
            base: {
              sha: context.baseSha,
              repo: { id: context.repositoryId, full_name: context.repositoryFullName },
            },
            head: {
              sha: context.headSha,
              repo: { id: context.headRepositoryId, full_name: context.headRepositoryFullName },
            },
          });
        }
        if (endpoint.includes('/commits/')) {
          const commitSha = endpoint.split('/commits/')[1];
          const treeSha = new Map([
            [context.headSha, context.headTreeSha],
            [context.baseSha, context.baseTreeSha],
            [sha('e'), context.mergeCandidateTreeSha],
          ]).get(commitSha);
          if (treeSha)
            return JSON.stringify({
              sha: commitSha,
              parents: [{ sha: context.baseSha }, { sha: context.headSha }],
              commit: { tree: { sha: treeSha } },
            });
        }
        if (endpoint.includes('/check-runs?'))
          return JSON.stringify([{ check_runs: [...currentCheckRuns, receiptCheckRun] }]);
        if (endpoint.includes('/reviews?')) return JSON.stringify([input.currentReviews]);
        if (endpoint.includes('/comments?')) return JSON.stringify([[]]);
        if (endpoint.includes('/attempts/1/jobs'))
          return JSON.stringify([
            {
              total_count: 4,
              jobs: input.workflowRuns[0].executionEvidence.map((execution) => ({
                id: execution.jobId,
                name: execution.checkRunId === 106 ? 'CodeQL' : `check-${execution.checkRunId}`,
                run_id: 301,
                run_attempt: 1,
                head_sha: context.headSha,
                status: 'completed',
                conclusion: 'success',
                check_run_url: `https://api.github.com/repos/${context.repositoryFullName}/check-runs/${execution.checkRunId}`,
                started_at: '2026-10-07T11:40:00Z',
                completed_at: '2026-10-07T11:45:00Z',
                steps: [
                  {
                    name: gates.REVIEW_CI_CONTEXT_STEP,
                    number: 1,
                    status: 'completed',
                    conclusion: 'success',
                    started_at: '2026-10-07T11:40:01Z',
                    completed_at: '2026-10-07T11:40:02Z',
                  },
                  ...(execution.checkRunId === 106
                    ? [
                        {
                          name: 'Record processed review CodeQL context',
                          number: 2,
                          status: 'completed',
                          conclusion: 'success',
                          started_at: '2026-10-07T11:40:03Z',
                          completed_at: '2026-10-07T11:40:04Z',
                        },
                      ]
                    : []),
                ],
              })),
            },
          ]);
        if (endpoint.includes('/steps/1/logs'))
          return `REVEALFLEET_REVIEW_CI_CONTEXT ${JSON.stringify({ ...codeql.context, sarifId: codeql.codeql.sarifId })}\n`;
        if (endpoint.includes('/code-scanning/sarifs/'))
          return JSON.stringify({
            processing_status: 'complete',
            analyses_url: `https://api.github.com/repos/${context.repositoryFullName}/code-scanning/analyses?sarif_id=${codeql.codeql.sarifId}`,
          });
        if (endpoint.includes('/code-scanning/analyses?'))
          return JSON.stringify([codeql.codeql.analyses]);
        if (endpoint.includes('/steps/0/logs'))
          return `REVEALFLEET_REVIEW_CI_CONTEXT ${JSON.stringify(input.workflowRuns[0].executionEvidence[0].context)}\n`;
        if (endpoint.includes('/check-runs/'))
          return JSON.stringify(
            currentCheckRuns.find(
              (check) => String(check.id) === endpoint.split('/check-runs/')[1],
            ),
          );
        if (endpoint.includes('/actions/runs?'))
          return JSON.stringify([
            { total_count: input.workflowRuns.length, workflow_runs: input.workflowRuns },
          ]);
        throw new Error(`unexpected endpoint ${endpoint}`);
      };
      const result = evaluateReceiptShadowForPr(
        context.pullRequest,
        context.repositoryFullName,
        ['packages/security/src/new.ts'],
        {
          controllerAppId: 30,
          codeqlEvidenceEnabled: true,
          maxLifetimeMs: 60 * 60_000,
          policyVersion: context.policyVersion,
          trustedKeys: input.trustedKeys,
          requiredChecks: input.requiredChecks,
          allowedHeadRepositories: [headRepository],
        },
        ghImpl,
        now,
      );
      expect(result, JSON.stringify(result)).toMatchObject(
        status === 'verified'
          ? { status: 'verified' }
          : { status: 'ineligible', reason: 'pull_request_changed_during_receipt_verification' },
      );
      expect(prReads).toBe(3);
    },
  );

  it('fails closed when workflow-run evidence is unavailable', () => {
    const { input, context, receiptCheckRun, currentCheckRuns } = fixture();
    const ghImpl = (args: string[]) => {
      const endpoint = args[1] ?? '';
      if (endpoint.includes('/files?'))
        return JSON.stringify([[{ filename: 'packages/security/src/new.ts' }]]);
      if (endpoint.endsWith('/pulls/3076'))
        return JSON.stringify({
          number: 3076,
          changed_files: 1,
          state: 'open',
          draft: false,
          mergeable: true,
          merged_at: null,
          merge_commit_sha: sha('e'),
          base: {
            sha: context.baseSha,
            repo: { id: context.repositoryId, full_name: context.repositoryFullName },
          },
          head: {
            sha: context.headSha,
            repo: { id: context.headRepositoryId, full_name: context.headRepositoryFullName },
          },
        });
      if (endpoint.includes('/commits/')) {
        const commitSha = endpoint.split('/commits/')[1];
        const treeSha = new Map([
          [context.headSha, context.headTreeSha],
          [context.baseSha, context.baseTreeSha],
          [sha('e'), context.mergeCandidateTreeSha],
        ]).get(commitSha);
        if (treeSha)
          return JSON.stringify({
            sha: commitSha,
            parents: [{ sha: context.baseSha }, { sha: context.headSha }],
            commit: { tree: { sha: treeSha } },
          });
      }
      if (endpoint.includes('/check-runs?'))
        return JSON.stringify([{ check_runs: [...currentCheckRuns, receiptCheckRun] }]);
      if (endpoint.includes('/reviews?')) return JSON.stringify([input.currentReviews]);
      if (endpoint.includes('/comments?')) return JSON.stringify([[]]);
      throw new Error('workflow API unavailable');
    };
    expect(() =>
      evaluateReceiptShadowForPr(
        context.pullRequest,
        context.repositoryFullName,
        ['packages/security/src/new.ts'],
        {
          controllerAppId: 30,
          maxLifetimeMs: 60 * 60_000,
          policyVersion: context.policyVersion,
          trustedKeys: input.trustedKeys,
          requiredChecks: input.requiredChecks,
        },
        ghImpl,
        now,
      ),
    ).toThrow('workflow API unavailable');
  });
});

describe('live native review revalidation', () => {
  it.each([
    ['missing review', []],
    ['dismissed review', [{ state: 'DISMISSED' }]],
    ['edited body', [{ body: 'Changed.' }]],
    ['different commit', [{ commit_id: sha('9') }]],
    ['different identity', [{ user: { id: 901, login: 'other[bot]', type: 'Bot' } }]],
    ['new inline finding', [{ inlineComments: [{ id: 1 }] }]],
  ])('holds on %s even if the controller check remains green', (_label, overrides) => {
    const { input } = fixture();
    const currentReviews = (overrides as Record<string, unknown>[]).map((item) => ({
      ...input.currentReviews[0],
      ...item,
    }));
    expect(verifyReceiptShadow({ ...input, currentReviews })).toMatchObject({ ok: false });
  });
});

describe('same-head trusted principal denials', () => {
  it.each(['CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'])(
    'rejects an independent %s review without requiring a verdict marker',
    (state) => {
      const { input } = fixture();
      input.currentReviews.push({
        ...input.currentReviews[0],
        id: 501,
        state,
        body: 'malformed / no approval marker',
      });
      expect(verifyReceiptShadow(input)).toMatchObject({
        ok: false,
        reason: 'receipt_native_review_same_head_denial',
      });
    },
  );
});

describe('fork receipt admission policy', () => {
  it('rejects an unconfigured fork before reading any head check or tree', () => {
    const { context } = fixture();
    const ghImpl = () =>
      JSON.stringify({
        state: 'open',
        draft: false,
        mergeable: true,
        base: {
          sha: context.baseSha,
          repo: { id: context.repositoryId, full_name: context.repositoryFullName },
        },
        head: {
          sha: context.headSha,
          repo: { id: 4321, full_name: 'approved-publisher/revealui' },
        },
      });
    expect(
      evaluateReceiptShadowForPr(
        context.pullRequest,
        context.repositoryFullName,
        [],
        {},
        ghImpl,
        now,
      ),
    ).toMatchObject({ status: 'ineligible', reason: 'pull_request_head_repository_not_supported' });
  });
});
