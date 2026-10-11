import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildOwnerOverrideComment,
  buildOwnerOverridePayload,
} from '../../../packages/harnesses/src/gates/signed-override.js';

const {
  SECURITY_PATHS,
  MAX_CLASSIFIABLE_FILES,
  classifyFiles,
  decideReviewGate,
  decideReceiptAdmission,
  fetchPrFiles,
  hitsForFiles,
  readReceiptConfig,
} = require('../security-review-gate.cjs');

const CLEAR_LABEL = 'sec-review:approved';
const noMarker = { status: 'no-marker' };
const holdVerdict = { status: 'hold', reviewer: 'reviewer', timestamp: '2026-07-17T00:13:55Z' };
const clearVerdict = { status: 'clear', reviewer: 'reviewer', timestamp: '2026-07-17T00:20:00Z' };

afterEach(() => vi.unstubAllEnvs());

// The enforcement-machinery markers this gate must self-protect. A PR editing
// any of these files has to carry a recorded guardrail-2 verdict before merge.
const ENFORCEMENT_MACHINERY_FILES = [
  'scripts/validate/security-review-gate.cjs',
  'scripts/validate/sec-audit-label-decision.cjs',
  'packages/harnesses/src/gates/security-paths.shared.json',
  '.github/workflows/security-review-gate.yml',
  '.github/workflows/sec-audit-label-guard.yml',
  '.github/workflows/security.yml',
];

describe('classifyFiles — enforcement-machinery self-protection', () => {
  it.each(ENFORCEMENT_MACHINERY_FILES)('flags %s as security-sensitive', (file) => {
    expect(classifyFiles([file])).toContain(file);
  });

  it('flags a whole changeset when only a machinery file is touched', () => {
    const changed = ['README.md', 'scripts/validate/sec-audit-label-decision.cjs'];
    expect(classifyFiles(changed)).toEqual(['scripts/validate/sec-audit-label-decision.cjs']);
  });

  it('does NOT flag an unrelated file (red-proof for the new markers)', () => {
    // This benign path contains none of the machinery markers. If the markers
    // were removed, ENFORCEMENT_MACHINERY_FILES above would stop being flagged;
    // this line guarantees the markers are not so broad they catch everything.
    expect(classifyFiles(['apps/marketing/app/components/Hero.tsx'])).toEqual([]);
  });
});

describe('trusted sparse gate build inputs', () => {
  it('checks out every workspace package in the security build dependency closure', () => {
    const packagesRoot = join(__dirname, '../../../packages');
    type WorkspaceManifest = {
      name?: unknown;
      dependencies?: Record<string, unknown>;
      optionalDependencies?: Record<string, unknown>;
    };
    const workspacePackages = new Map<string, { directory: string; manifest: WorkspaceManifest }>();
    for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = join(packagesRoot, entry.name);
      const manifestPath = join(directory, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as WorkspaceManifest;
      if (typeof manifest.name === 'string')
        workspacePackages.set(manifest.name, { directory, manifest });
    }

    const requiredPackages = new Set<string>();
    const visit = (name: string) => {
      if (requiredPackages.has(name)) return;
      const workspacePackage = workspacePackages.get(name);
      if (!workspacePackage) return;
      requiredPackages.add(name);
      const dependencies = {
        ...workspacePackage.manifest.dependencies,
        ...workspacePackage.manifest.optionalDependencies,
      };
      for (const [dependency, specifier] of Object.entries(dependencies)) {
        if (typeof specifier === 'string' && specifier.startsWith('workspace:')) visit(dependency);
      }
    };
    visit('@revealui/security');

    for (const workflowName of ['security-review-gate.yml', 'sec-audit-label-guard.yml']) {
      const workflow = readFileSync(
        join(__dirname, `../../../.github/workflows/${workflowName}`),
        'utf8',
      );
      const sparseCheckout = workflow.match(
        /sparse-checkout:\s*\|\s*\n([\s\S]*?)sparse-checkout-cone-mode:/,
      )?.[1];
      expect(sparseCheckout, `${workflowName} sparse-checkout block`).toBeDefined();
      for (const name of requiredPackages) {
        const { directory } = workspacePackages.get(name)!;
        const checkoutPath = `packages/${directory.slice(packagesRoot.length + 1)}/`;
        expect(sparseCheckout, `${workflowName} must include ${checkoutPath}`).toContain(
          checkoutPath,
        );
      }
    }
  });
});

describe('classifyFiles — maintained push admission and execution entry points', () => {
  const protectedFiles = [
    '.husky/pre-push',
    'scripts/git-hooks/push.sh',
    'scripts/git-hooks/push-admission.cjs',
    'scripts/git-hooks/cleanup.sh',
    'scripts/git-hooks/__tests__/push.test.cjs',
    'packages/scripts/exec.ts',
    'scripts/gates/ci-gate.ts',
    'scripts/gates/__tests__/ci-gate-worker-lifecycle.test.ts',
    'package.json',
    'packages/harnesses/package.json',
  ];

  it.each(protectedFiles)('requires security review for %s', (file) => {
    expect(classifyFiles([file])).toEqual([file]);
    expect(
      decideReviewGate({ verdict: noMarker, labels: [CLEAR_LABEL], reviewDecision: 'APPROVED' })
        .action,
    ).toBe('hold');
  });

  it('keeps code-owner review on the same push and manifest surfaces', () => {
    const owners = readFileSync(join(__dirname, '../../../.github/CODEOWNERS'), 'utf8');
    for (const pattern of [
      '/.husky/pre-push',
      '/scripts/git-hooks/',
      '/packages/scripts/exec.ts',
      '/scripts/gates/',
      '**/package.json',
    ]) {
      expect(owners.split('\n')).toContain(`${pattern} @joshua-v-dev @RevealUIStudio`);
    }
  });

  it('does not classify normal cache content or documentation as execution policy', () => {
    expect(
      classifyFiles([
        'docs/CI_CD_GUIDE.md',
        'apps/admin/.next/cache/entry',
        'packages/scripts/paths.ts',
        'scripts/utils/base.ts',
      ]),
    ).toEqual([]);
  });
});

// GAP-404: shared markers (security-paths.shared.json) must drive classifyFiles.
// These three surfaces were the GAP-400 false-pass class — sessions, editor, audit store.
describe('classifyFiles — shared SECURITY_PATHS source (GAP-404)', () => {
  it('loads a non-empty shared marker list', () => {
    expect(Array.isArray(SECURITY_PATHS)).toBe(true);
    expect(SECURITY_PATHS.length).toBeGreaterThan(20);
    expect(SECURITY_PATHS).toContain('packages/editor/');
    expect(SECURITY_PATHS).toContain('packages/db/src/audit-store');
    expect(SECURITY_PATHS).toContain('routes/content/sessions');
  });

  it.each([
    'apps/server/src/routes/content/sessions.ts',
    'packages/editor/src/canvas.tsx',
    'packages/db/src/audit-store.ts',
    'packages/db/src/schema/audit-log.ts',
    'packages/db/migrations/0026_audit_append_only.sql',
    'packages/harnesses/src/hooks/policy.ts',
  ])('flags %s via shared markers', (file) => {
    expect(classifyFiles([file])).toContain(file);
  });
});

describe('decideReviewGate — a live REQUEST-CHANGES holds, overriding the label', () => {
  it('HOLDS on a live REQUEST-CHANGES even with the clearance label present', () => {
    const d = decideReviewGate({ verdict: holdVerdict, labels: [CLEAR_LABEL] });
    expect(d.action).toBe('hold');
    expect(d.kind).toBe('request-changes');
  });
});

describe('decideReviewGate — owner signature is the only grant', () => {
  it.each([noMarker, clearVerdict])(
    'denies labels, reviews and reviewer markers without a signature',
    (verdict) => {
      expect(
        decideReviewGate({ verdict, labels: [CLEAR_LABEL], reviewDecision: 'APPROVED' }).action,
      ).toBe('hold');
    },
  );
  it('denies a valid signature without a request label', () => {
    expect(
      decideReviewGate({ verdict: noMarker, labels: [], ownerVerification: { ok: true } }).action,
    ).toBe('hold');
  });
  it('clears a request label and valid owner signature', () => {
    expect(
      decideReviewGate({
        verdict: clearVerdict,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: true, url: 'signed-comment' },
      }),
    ).toEqual({ action: 'clear', kind: 'owner-signature', url: 'signed-comment' });
  });
  it('keeps a live REQUEST-CHANGES above even a valid owner signature', () => {
    expect(
      decideReviewGate({
        verdict: holdVerdict,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: true },
      }).kind,
    ).toBe('request-changes');
  });
});

describe('fetchPrFiles — complete revision-bound JSON collection', () => {
  function fixture(
    rows: Array<{ filename: string; previous_filename?: string }>,
    count = rows.length,
  ) {
    const metadata = {
      number: 7,
      changed_files: count,
      head: { sha: 'a'.repeat(40), repo: { id: 123, full_name: 'synthetic/repository' } },
      base: { sha: 'b'.repeat(40), repo: { id: 123, full_name: 'synthetic/repository' } },
    };
    const calls: string[][] = [];
    let reads = 0;
    const transport = (args: string[]) => {
      calls.push(args);
      if (args[1]?.includes('/files?'))
        return JSON.stringify([rows.slice(0, 100), rows.slice(100)]);
      reads++;
      return JSON.stringify(metadata);
    };
    return { metadata, calls, transport, reads: () => reads };
  }

  it('sees a protected path beyond the first page', () => {
    const protectedPath = '.github/workflows/security-review-gate.yml';
    const rows = Array.from({ length: 150 }, (_, i) => ({
      filename: i === 120 ? protectedPath : `docs/page-${i}.md`,
    }));
    const value = fixture(rows);
    const paths = fetchPrFiles(7, 'synthetic/repository', value.transport);
    expect(paths).toHaveLength(150);
    expect(classifyFiles(paths)).toContain(protectedPath);
    expect(value.calls[1]).toEqual([
      'api',
      'repos/synthetic/repository/pulls/7/files?per_page=100',
      '--paginate',
      '--slurp',
    ]);
    expect(value.reads()).toBe(2);
  });

  it('retains repository placeholders when no repository is supplied', () => {
    const value = fixture([{ filename: 'README.md' }]);
    fetchPrFiles(7, undefined, value.transport);
    expect(value.calls[0][1]).toBe('repos/{owner}/{repo}/pulls/7');
  });

  it('classifies the previous path of a rename while counting one file', () => {
    const value = fixture([
      {
        filename: 'apps/marketing/credentials.ts',
        previous_filename: 'packages/security/credentials.ts',
      },
    ]);
    expect(classifyFiles(fetchPrFiles(7, 'synthetic/repository', value.transport))).toContain(
      'packages/security/credentials.ts',
    );
  });

  it('preserves filename boundaries containing newlines', () => {
    const filename = 'docs/first\nsecond.md';
    const value = fixture([{ filename }]);
    expect(fetchPrFiles(7, 'synthetic/repository', value.transport)).toEqual([filename]);
  });

  it('rejects paths collected after the expected candidate changes', () => {
    const value = fixture([{ filename: 'README.md' }]);
    const expected = structuredClone(value.metadata);
    value.metadata.head.sha = 'c'.repeat(40);
    expect(() => fetchPrFiles(7, 'synthetic/repository', value.transport, expected)).toThrow(
      'pull_request_changed_during_file_collection',
    );
  });

  it('rejects an omitted benign-looking file list', () => {
    const value = fixture([{ filename: 'README.md' }], 2);
    expect(() => fetchPrFiles(7, 'synthetic/repository', value.transport)).toThrow(
      'incomplete_pull_request_files',
    );
  });

  it('rejects duplicate filenames even when the count matches', () => {
    const value = fixture([{ filename: 'README.md' }, { filename: 'README.md' }]);
    expect(() => fetchPrFiles(7, 'synthetic/repository', value.transport)).toThrow(
      'invalid_pull_request_files',
    );
  });

  it('rejects the API ceiling before collecting files', () => {
    const value = fixture([], MAX_CLASSIFIABLE_FILES);
    expect(() => fetchPrFiles(7, 'synthetic/repository', value.transport)).toThrow(
      'pull_request_file_limit',
    );
    expect(value.calls).toHaveLength(1);
  });

  it.each(['head', 'base', 'count', 'repository'])(
    'rejects a changed %s during collection',
    (change) => {
      const value = fixture([{ filename: 'README.md' }]);
      const transport = (args: string[]) => {
        if (value.reads() === 1 && !args[1]?.includes('/files?')) {
          if (change === 'head') value.metadata.head.sha = 'c'.repeat(40);
          if (change === 'base') value.metadata.base.sha = 'c'.repeat(40);
          if (change === 'count') value.metadata.changed_files = 2;
          if (change === 'repository') value.metadata.head.repo.id = 456;
        }
        return value.transport(args);
      };
      expect(() => fetchPrFiles(7, 'synthetic/repository', transport)).toThrow(
        'pull_request_changed_during_file_collection',
      );
    },
  );
});

describe('hitsForFiles — the API ceiling fails closed', () => {
  const benign = (n: number) => Array.from({ length: n }, (_, i) => `docs/page-${i}.md`);

  it('classifies normally below the ceiling', () => {
    expect(hitsForFiles(benign(MAX_CLASSIFIABLE_FILES - 1))).toHaveLength(0);
  });
  it('treats a list at the ceiling as security-sensitive unconditionally', () => {
    const hits = hitsForFiles(benign(MAX_CLASSIFIABLE_FILES));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toContain('failing closed');
  });
});

describe('SECURITY_PATHS — machinery markers present', () => {
  const MACHINERY_MARKERS = [
    'scripts/validate/security-review-gate',
    'scripts/validate/sec-audit-label-decision',
    '.github/workflows/security-review-gate',
    '.github/workflows/sec-audit-label-guard',
    '.github/workflows/security.yml',
  ];

  it.each(MACHINERY_MARKERS)('includes the %s marker', (marker) => {
    expect(SECURITY_PATHS).toContain(marker);
  });
});

const {
  isPromotePr,
  decidePromoteUpstreamCoverage,
  prRecordHasVerdict,
} = require('../security-review-gate.cjs');

describe('isPromotePr — GAP-458 promote detection', () => {
  it('recognizes test → main', () => {
    expect(isPromotePr('main', 'test')).toBe(true);
  });
  it('rejects feature → test', () => {
    expect(isPromotePr('test', 'fix/gap-454')).toBe(false);
  });
  it('rejects main → test backflow', () => {
    expect(isPromotePr('test', 'main')).toBe(false);
  });
});

describe('prRecordHasVerdict — promotion never inherits label-only grants', () => {
  it('denies legacy labels and approving reviews', () => {
    expect(
      prRecordHasVerdict({ merged: true, labels: [CLEAR_LABEL], reviewDecision: 'APPROVED' }),
    ).toBe(false);
  });
  it('requires both merged status and the signed door', () => {
    expect(
      prRecordHasVerdict({
        merged: true,
        verdict: noMarker,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: true },
      }),
    ).toBe(true);
    expect(
      prRecordHasVerdict({
        merged: false,
        verdict: noMarker,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: true },
      }),
    ).toBe(false);
  });
  it('denies live reviewer hold and expired signature', () => {
    expect(
      prRecordHasVerdict({
        merged: true,
        verdict: holdVerdict,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: true },
      }),
    ).toBe(false);
    expect(
      prRecordHasVerdict({
        merged: true,
        verdict: noMarker,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: false, reason: 'expired' },
      }),
    ).toBe(false);
  });
});

describe('decidePromoteUpstreamCoverage — GAP-458', () => {
  it('CLEARS when every security commit has a covering PR with verdict', () => {
    const d = decidePromoteUpstreamCoverage([
      { sha: 'aaa1111', shortSha: 'aaa1111', prs: [{ number: 2273, hasVerdict: true }] },
      { sha: 'bbb2222', shortSha: 'bbb2222', prs: [{ number: 2273, hasVerdict: true }] },
    ]);
    expect(d.action).toBe('clear');
    expect(d.kind).toBe('upstream-verdict');
    expect(d.coveredCount).toBe(2);
  });

  it('HOLDS and names uncovered commits (red seed)', () => {
    const d = decidePromoteUpstreamCoverage([
      { sha: 'aaa1111deadbeef', shortSha: 'aaa1111', prs: [{ number: 2273, hasVerdict: true }] },
      { sha: 'ccc3333orphan00', shortSha: 'ccc3333', prs: [] },
      {
        sha: 'ddd4444noverdict',
        shortSha: 'ddd4444',
        prs: [{ number: 9999, hasVerdict: false }],
      },
    ]);
    expect(d.action).toBe('hold');
    expect(d.kind).toBe('uncovered-commits');
    expect(d.uncovered).toEqual(['ccc3333', 'ddd4444']);
  });

  it('HOLDS when coverage list is empty (fail closed)', () => {
    const d = decidePromoteUpstreamCoverage([]);
    expect(d.action).toBe('hold');
    expect(d.kind).toBe('no-security-commits');
  });
});

const {
  fetchPrDiscussion,
  verifyPrOwnerRecord,
  fetchCommitPulls,
  fetchPrCommitShas,
  resolveAllowedSigners,
} = require('../security-review-gate.cjs');
const target = 'RevealUIStudio/revealui';
const featureHead = 'a'.repeat(40);

describe('owner grant evidence adapter', () => {
  it('reads the canonical REVEALFLEET signer variable', () => {
    const canonical = process.env.REVEALFLEET_OVERRIDE_SIGNERS;
    try {
      process.env.REVEALFLEET_OVERRIDE_SIGNERS = 'canonical-anchor';
      expect(resolveAllowedSigners()).toBe('canonical-anchor');
      expect(resolveAllowedSigners('explicit-anchor')).toBe('explicit-anchor');
    } finally {
      if (canonical === undefined) delete process.env.REVEALFLEET_OVERRIDE_SIGNERS;
      else process.env.REVEALFLEET_OVERRIDE_SIGNERS = canonical;
    }
  });

  it('paginates comments AND reviews and normalizes reviewer identities', () => {
    const calls: string[][] = [];
    const result = fetchPrDiscussion(91, target, (args: string[]) => {
      calls.push(args);
      return JSON.stringify([
        [
          {
            body: 'first',
            user: { login: 'owner' },
            created_at: '2026-09-30T01:00:00Z',
            submitted_at: '2026-09-30T01:00:00Z',
            html_url: 'url',
          },
        ],
        [{ body: 'second', user: { login: 'reviewer' } }],
      ]);
    });
    expect(calls.every((args) => args.includes('--paginate') && args.includes('--slurp'))).toBe(
      true,
    );
    expect(result.comments).toHaveLength(2);
    expect(result.reviews).toHaveLength(2);
    expect(result.comments[0]).toMatchObject({ author: { login: 'owner' }, url: 'url' });
  });
  it('fails closed on incomplete or malformed paginated evidence', () => {
    expect(() => fetchPrDiscussion(91, target, () => '{}')).toThrow();
    expect(() => fetchPrDiscussion(91, target, () => '[[{"body":null}]]')).toThrow();
  });
  it('passes the trusted target and exact feature head to the sole shared verifier', () => {
    const verifier = vi.fn(() => ({ ok: true }));
    expect(
      verifyPrOwnerRecord(
        { author: { login: 'owner' }, labels: [{ name: CLEAR_LABEL }], headRefOid: featureHead },
        91,
        target,
        { comments: [], reviews: [] },
        'owner-anchor',
        verifier,
      ).action,
    ).toBe('clear');
    expect(verifier).toHaveBeenCalledWith({
      comments: [],
      allowedSigners: 'owner-anchor',
      expected: { repo: target, pr: 91, head: featureHead, gate: 'sec-review' },
    });
    // No historical `now` is supplied: expired historical grants cannot be revived.
  });
  it('does not let the signature verifier erase a paginated live reviewer hold', () => {
    const verifier = vi.fn(() => ({ ok: true }));
    const decision = verifyPrOwnerRecord(
      { author: { login: 'owner' }, labels: [{ name: CLEAR_LABEL }], headRefOid: featureHead },
      91,
      target,
      {
        comments: [
          {
            body: '<!-- guardrail2-verdict: REQUEST-CHANGES -->',
            author: { login: 'reviewer' },
            createdAt: '2026-09-30T01:00:00Z',
          },
        ],
        reviews: [],
      },
      'anchor',
      verifier,
    );
    expect(decision.kind).toBe('request-changes');
    expect(verifier).not.toHaveBeenCalled();
  });
  it('denies commit-list truncation at the supported API ceiling', () => {
    expect(() =>
      fetchPrCommitShas(91, target, () =>
        Array.from({ length: 250 }, () => featureHead).join('\n'),
      ),
    ).toThrow('API ceiling');
  });
});

describe('receipt gate configuration', () => {
  it('is disabled unless the base-trusted workflow opts into shadow or enforce mode', () => {
    expect(readReceiptConfig({})).toBeUndefined();
  });

  it('requires complete trusted policy when shadow mode is enabled', () => {
    expect(() => readReceiptConfig({ REVIEW_RECEIPT_MODE: 'shadow' })).toThrow(
      'REVIEW_RECEIPT_CONTROLLER_APP_ID is required',
    );
  });

  it('accepts enforce mode only with the same complete trusted policy', () => {
    expect(() => readReceiptConfig({ REVIEW_RECEIPT_MODE: 'enforce' })).toThrow(
      'REVIEW_RECEIPT_CONTROLLER_APP_ID is required',
    );
    expect(() => readReceiptConfig({ REVIEW_RECEIPT_MODE: 'observe' })).toThrow(
      'REVIEW_RECEIPT_MODE must be shadow or enforce',
    );
    expect(
      readReceiptConfig({
        REVIEW_RECEIPT_MODE: 'enforce',
        REVIEW_RECEIPT_CONTROLLER_APP_ID: '30',
        REVIEW_RECEIPT_MAX_LIFETIME_MS: '3600000',
        REVIEW_RECEIPT_POLICY_VERSION: 'policy-1',
        REVIEW_RECEIPT_TRUSTED_KEYS: JSON.stringify({ key: 'public key' }),
        REVIEW_RECEIPT_REQUIRED_CHECKS: JSON.stringify([
          {
            name: 'CI Feedback',
            appId: 15368,
            workflowId: 220400161,
            workflowPath: '.github/workflows/ci.yml',
            event: 'pull_request',
          },
          { name: 'CodeQL', appId: 57789 },
          {
            name: 'Security Gate',
            appId: 15368,
            workflowId: 401,
            workflowPath: '.github/workflows/security.yml',
            event: 'pull_request',
          },
          {
            name: 'Dependency Review',
            appId: 15368,
            workflowId: 401,
            workflowPath: '.github/workflows/security.yml',
            event: 'pull_request',
          },
          {
            name: 'Secret Scanning (Gitleaks)',
            appId: 15368,
            workflowId: 401,
            workflowPath: '.github/workflows/security.yml',
            event: 'pull_request',
          },
        ]),
      }),
    ).toMatchObject({ mode: 'enforce', controllerAppId: 30 });
  });

  it('lets only a verified receipt replace the owner grant in enforce mode', () => {
    const ownerHold = { action: 'hold', kind: 'no-owner-signature' };
    expect(
      decideReceiptAdmission({
        mode: 'shadow',
        receiptResult: { status: 'verified', receiptId: 'receipt-1' },
        ownerDecision: ownerHold,
      }),
    ).toEqual(ownerHold);
    expect(
      decideReceiptAdmission({
        mode: 'enforce',
        receiptResult: { status: 'ineligible', reason: 'stale-head' },
        ownerDecision: ownerHold,
      }),
    ).toMatchObject({ action: 'hold', kind: 'invalid-app-receipt', reason: 'stale-head' });
    expect(
      decideReceiptAdmission({
        mode: 'enforce',
        receiptResult: { status: 'verified', receiptId: 'receipt-1' },
        ownerDecision: ownerHold,
      }),
    ).toMatchObject({ action: 'clear', kind: 'app-receipt', receiptId: 'receipt-1' });
  });

  it('keeps live reviewer holds authoritative over receipt admission', () => {
    const reviewerHold = {
      action: 'hold',
      kind: 'request-changes',
      reviewer: 'codex',
      timestamp: '2026-10-07T12:00:00Z',
    };
    expect(
      decideReceiptAdmission({
        mode: 'enforce',
        receiptResult: { status: 'verified', receiptId: 'receipt-1' },
        ownerDecision: reviewerHold,
      }),
    ).toEqual(reviewerHold);
  });

  it('rejects partial receipt settings without an explicit gate mode', () => {
    expect(() => readReceiptConfig({ REVIEW_RECEIPT_POLICY_VERSION: 'policy-1' })).toThrow(
      'REVIEW_RECEIPT_MODE is required when receipt settings are present',
    );
  });

  it('rejects duplicate required check selectors', () => {
    expect(() =>
      readReceiptConfig({
        REVIEW_RECEIPT_MODE: 'shadow',
        REVIEW_RECEIPT_CONTROLLER_APP_ID: '30',
        REVIEW_RECEIPT_MAX_LIFETIME_MS: '3600000',
        REVIEW_RECEIPT_POLICY_VERSION: 'policy-1',
        REVIEW_RECEIPT_TRUSTED_KEYS: JSON.stringify({ key: 'public key' }),
        REVIEW_RECEIPT_REQUIRED_CHECKS: JSON.stringify([
          { name: 'CI', appId: 20 },
          { name: 'CI', appId: 20 },
        ]),
      }),
    ).toThrow('REVIEW_RECEIPT_REQUIRED_CHECKS contains duplicate selectors');
  });

  it('rejects receipt policies that omit mandatory exact-head security checks', () => {
    expect(() =>
      readReceiptConfig({
        REVIEW_RECEIPT_MODE: 'shadow',
        REVIEW_RECEIPT_CONTROLLER_APP_ID: '30',
        REVIEW_RECEIPT_MAX_LIFETIME_MS: '3600000',
        REVIEW_RECEIPT_POLICY_VERSION: 'policy-1',
        REVIEW_RECEIPT_TRUSTED_KEYS: JSON.stringify({ key: 'public key' }),
        REVIEW_RECEIPT_REQUIRED_CHECKS: JSON.stringify([{ name: 'CI', appId: 20 }]),
      }),
    ).toThrow('REVIEW_RECEIPT_REQUIRED_CHECKS omits a mandatory security check');
  });

  it('grants the base-trusted gate read access to check-run receipt evidence', () => {
    const workflow = readFileSync(
      join(__dirname, '../../../.github/workflows/security-review-gate.yml'),
      'utf8',
    );
    expect(workflow).toContain('checks: read');
    for (const name of [
      'REVIEW_RECEIPT_MODE',
      'REVIEW_RECEIPT_CONTROLLER_APP_ID',
      'REVIEW_RECEIPT_TRUSTED_KEYS',
      'REVIEW_RECEIPT_POLICY_VERSION',
      'REVIEW_RECEIPT_MAX_LIFETIME_MS',
      'REVIEW_RECEIPT_REQUIRED_CHECKS',
    ]) {
      const expression = `\${{ vars.${name} }}`;
      expect(workflow).toContain(`${name}: ${expression}`);
    }
  });
});

describe('signed merged feature promotion coverage', () => {
  function fixture({
    merged = true,
    signed = true,
    sameHead = true,
    member = true,
    hold = false,
    useConfiguredAnchor = false,
  } = {}) {
    const sha = 'b'.repeat(40);
    const run = (args: string[]) => {
      if (args[0] === 'pr')
        return JSON.stringify({
          labels: [{ name: CLEAR_LABEL }],
          author: { login: 'owner' },
          headRefOid: featureHead,
          mergedAt: merged ? '2026-09-30T01:00:00Z' : null,
        });
      const endpoint = args[1] ?? '';
      if (endpoint.includes('/commits/') && endpoint.includes('/pulls?'))
        return JSON.stringify([
          [
            {
              number: 91,
              merged_at: merged ? 'yes' : null,
              base: { repo: { full_name: target } },
              head: { sha: sameHead ? featureHead : 'c'.repeat(40) },
            },
          ],
        ]);
      if (endpoint.includes('/comments?'))
        return JSON.stringify([
          hold
            ? [
                {
                  body: '<!-- guardrail2-verdict: REQUEST-CHANGES -->',
                  user: { login: 'reviewer' },
                  created_at: '2026-09-30T01:00:00Z',
                },
              ]
            : [],
        ]);
      if (endpoint.includes('/reviews?')) return '[[]]';
      if (endpoint.endsWith('/commits')) return member ? `${sha}\n` : `${'d'.repeat(40)}\n`;
      throw new Error(`unexpected endpoint ${endpoint}`);
    };
    return fetchCommitPulls(sha, target, 99, run, {
      allowedSigners: useConfiguredAnchor ? undefined : 'anchor',
      verifyImpl: ({ allowedSigners }: { allowedSigners: string }) =>
        signed && (!useConfiguredAnchor || allowedSigners === 'anchor')
          ? { ok: true }
          : { ok: false, reason: 'missing-or-invalid-anchor' },
    });
  }
  it('accepts a current signed exact-head merged feature containing the commit', () =>
    expect(fixture()).toEqual([{ number: 91, hasVerdict: true }]));
  it('denies unmerged association', () => expect(fixture({ merged: false })).toEqual([]));
  it('uses the canonical configured anchor for merged promotion coverage', () => {
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', 'anchor');
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', 'different-deprecated-anchor');
    expect(fixture({ useConfiguredAnchor: true })).toEqual([{ number: 91, hasVerdict: true }]);
  });
  it('denies promotion coverage when only deprecated configuration is populated', () => {
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', undefined);
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', 'anchor');
    expect(fixture({ useConfiguredAnchor: true })).toEqual([{ number: 91, hasVerdict: false }]);
  });
  it.each([{ signed: false }, { sameHead: false }, { member: false }, { hold: true }])(
    'denies missing or mismatched owner evidence %j',
    (options) => expect(fixture(options)[0].hasVerdict).toBe(false),
  );
});

it('real SSHSIG passes through the existing compiled resolver and sensitive gate decision', () => {
  const directory = mkdtempSync(join(tmpdir(), 'security-door-fixture-'));
  try {
    const key = join(directory, 'owner');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
    const payload = join(directory, 'payload');
    const expires = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    writeFileSync(
      payload,
      buildOwnerOverridePayload(
        { repo: target, pr: 91, head: featureHead, gate: 'sec-review' },
        expires,
      ),
    );
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', 'revealfleet-override', payload], {
      stdio: 'pipe',
    });
    const body = buildOwnerOverrideComment(
      readFileSync(payload, 'utf8'),
      readFileSync(`${payload}.sig`, 'utf8'),
    );
    const anchor = `owner@revealui.com ${readFileSync(`${key}.pub`, 'utf8')}`;
    const data = {
      author: { login: 'owner' },
      labels: [{ name: CLEAR_LABEL }],
      headRefOid: featureHead,
    };
    const discussion = { comments: [{ body, url: 'signed-fixture' }], reviews: [] };
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', anchor);
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', 'different-deprecated-anchor');
    expect(verifyPrOwnerRecord(data, 91, target, discussion)).toMatchObject({
      action: 'clear',
      kind: 'owner-signature',
      url: 'signed-fixture',
    });
    expect(
      verifyPrOwnerRecord({ ...data, headRefOid: 'b'.repeat(40) }, 91, target, discussion).action,
    ).toBe('hold');
    expect(verifyPrOwnerRecord(data, 91, target, discussion, '').action).toBe('hold');
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', undefined);
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', anchor);
    expect(verifyPrOwnerRecord(data, 91, target, discussion)).toMatchObject({
      action: 'hold',
      reason: 'missing-owner-anchor',
    });
    expect(
      verifyPrOwnerRecord({ ...data, labels: [] }, 91, target, discussion, anchor).action,
    ).toBe('hold');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
