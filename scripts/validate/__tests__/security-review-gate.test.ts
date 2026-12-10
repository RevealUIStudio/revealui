import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildOwnerOverrideComment,
  buildOwnerOverridePayload,
} from '../../../packages/harnesses/src/gates/signed-override.js';

const {
  SECURITY_PATHS,
  MAX_CLASSIFIABLE_FILES,
  classifyFiles,
  decideReviewGate,
  fetchPrFiles,
  hitsForFiles,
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
  'scripts/validate/security-paths.shared.json',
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

describe('classifyFiles: client leak scanner surfaces', () => {
  it.each([
    '.github/workflows/check-client-leaks.yml',
    '.github/workflows/check-client-leaks-publisher.yml',
    '.gitleaks.issues.toml',
    'scripts/check-client-leaks.sh',
    '.github/workflows/issue-leak-scan.yml',
  ])('flags %s as a security path', (file) => {
    expect(classifyFiles([file])).toEqual([file]);
  });

  it('keeps code-owner review on the scanner and its rule file', () => {
    const owners = readFileSync(join(__dirname, '../../../.github/CODEOWNERS'), 'utf8');
    for (const pattern of ['/scripts/check-client-leaks.sh', '/.gitleaks.issues.toml']) {
      expect(owners.split('\n')).toContain(`${pattern} @joshua-v-dev @RevealUIStudio`);
    }
  });

  it('does not flag unrelated leak tooling', () => {
    expect(classifyFiles(['scripts/leak-scan/README.md', 'docs/gitleaks.md'])).toEqual([]);
  });
});

describe('classifyFiles: reviewer surfaces', () => {
  it.each([
    '.github/workflows/trusted-reviewer.yml',
    'apps/review-controller/src/trusted-reviewer.ts',
    'apps/review-controller/config/allowlist.json',
    'scripts/review-laptop/rvw-session',
    'scripts/review-laptop/rvw-approve',
    'scripts/review-laptop/units/rvw-session.service',
  ])('flags %s as a security path', (file) => {
    expect(classifyFiles([file])).toEqual([file]);
  });

  it.each([
    'scripts/review-laptop/',
    'apps/review-controller/',
    '.github/workflows/trusted-reviewer',
  ])('lists the %s marker', (marker) => {
    expect(SECURITY_PATHS).toContain(marker);
  });

  it('keeps code-owner review on the reviewer code paths', () => {
    const owners = readFileSync(join(__dirname, '../../../.github/CODEOWNERS'), 'utf8');
    for (const pattern of ['/apps/review-controller/', '/scripts/review-laptop/']) {
      expect(owners.split('\n')).toContain(`${pattern} @joshua-v-dev @RevealUIStudio`);
    }
    expect(owners.split('\n')).toContain('/.github/workflows/ @joshua-v-dev @RevealUIStudio');
  });

  it('does not flag unrelated review tooling', () => {
    expect(
      classifyFiles([
        'scripts/review/README.md',
        'scripts/review-laptops.md',
        'docs/review-laptop.md',
      ]),
    ).toEqual([]);
  });
});

describe('classifyFiles: validator data, validator runner, and main CI workflow', () => {
  const marked = [
    'scripts/validate/raw-sql-allowlist.json',
    'scripts/sync/secret-paths.ts',
    'scripts/ci/run-base-validators.mjs',
    '.github/workflows/ci.yml',
  ];

  it.each(marked)('flags %s as a security path', (file) => {
    expect(SECURITY_PATHS).toContain(file);
    expect(classifyFiles([file])).toEqual([file]);
  });

  it('does not flag files that sit next to those markers', () => {
    expect(
      classifyFiles([
        'scripts/validate/raw-sql.ts',
        'scripts/sync/secret-path-drift.ts',
        'scripts/cleanup/run-base-validators.ts',
        '.github/workflows/deploy-test.yml',
      ]),
    ).toEqual([]);
  });
});

describe('decideReviewGate — a live REQUEST-CHANGES holds, overriding the label', () => {
  it('HOLDS on a live REQUEST-CHANGES even with the clearance label present', () => {
    const d = decideReviewGate({ verdict: holdVerdict, labels: [CLEAR_LABEL] });
    expect(d.action).toBe('hold');
    expect(d.kind).toBe('request-changes');
  });
});

describe('decideReviewGate: a review receipt is the only grant', () => {
  it.each([noMarker, clearVerdict])(
    'denies labels, reviews and reviewer markers without a receipt',
    (verdict) => {
      expect(
        decideReviewGate({ verdict, labels: [CLEAR_LABEL], reviewDecision: 'APPROVED' }).action,
      ).toBe('hold');
    },
  );
  it('clears an exact-head receipt without a request label', () => {
    expect(
      decideReviewGate({
        verdict: noMarker,
        labels: [],
        ownerVerification: { ok: true, url: 'receipt' },
      }),
    ).toEqual({ action: 'clear', kind: 'review-receipt', url: 'receipt' });
  });
  it('keeps a live REQUEST-CHANGES above a valid receipt', () => {
    expect(
      decideReviewGate({
        verdict: holdVerdict,
        labels: [CLEAR_LABEL],
        ownerVerification: { ok: true },
      }).kind,
    ).toBe('request-changes');
  });
});

describe('fetchPrFiles — the full paginated list, not the 100-file window', () => {
  // The regression this pins: `gh pr view --json files` caps at 100 entries, so a
  // 641-file promotion whose 19 security paths all sat beyond the window was
  // classified "not security-sensitive" by a REQUIRED check. The fetch must page
  // the REST endpoint and classification must see every file.
  const sensitive = '.github/workflows/security-review-gate.yml';
  const bigList = Array.from({ length: 150 }, (_, i) =>
    i === 120 ? sensitive : `apps/docs/content/page-${String(i).padStart(3, '0')}.md`,
  );

  it('returns every file and classification sees a sensitive path beyond index 100', () => {
    const calls: string[][] = [];
    const ghImpl = (args: string[]) => {
      calls.push(args);
      return `${bigList.join('\n')}\n`;
    };
    const files = fetchPrFiles(1925, 'RevealUIStudio/revealui', ghImpl);
    expect(files).toHaveLength(150);
    expect(calls[0]).toContain('api');
    expect(calls[0]).toContain('--paginate');
    expect(calls[0]).toContain('repos/RevealUIStudio/revealui/pulls/1925/files');
    expect(classifyFiles(files)).toContain(sensitive);
  });

  it('resolves the repo from the current directory when --repo is absent', () => {
    const calls: string[][] = [];
    const ghImpl = (args: string[]) => {
      calls.push(args);
      return 'README.md\n';
    };
    fetchPrFiles(7, undefined, ghImpl);
    expect(calls[0]).toContain('repos/{owner}/{repo}/pulls/7/files');
  });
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
  buildPromoteCoverage,
  fetchReviewReceipt,
  reviewReceiptObjectPath,
  buildReviewReceiptRequest,
  REVIEW_RECEIPT_MAX_BYTES,
} = require('../security-review-gate.cjs');
const target = 'RevealUIStudio/revealui';
const featureHead = 'a'.repeat(40);

describe('owner grant evidence adapter', () => {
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
        {
          comments: [{ body: 'comment-override', url: 'https://example.test/comment' }],
          reviews: [],
        },
        'owner-anchor',
        verifier,
        'controller-receipt',
      ).action,
    ).toBe('clear');
    expect(verifier).toHaveBeenCalledWith({
      comments: [{ body: 'controller-receipt' }],
      allowedSigners: 'owner-anchor',
      expected: { repo: target, pr: 91, head: featureHead, gate: 'sec-review' },
    });
    // No historical `now` is supplied: expired historical grants cannot be revived.
  });
  it('does not send pull request comments to the receipt verifier', () => {
    const verifier = vi.fn(() => ({ ok: true }));
    const decision = verifyPrOwnerRecord(
      { author: { login: 'owner' }, labels: [{ name: CLEAR_LABEL }], headRefOid: featureHead },
      91,
      target,
      { comments: [{ body: 'comment-override' }], reviews: [{ body: 'APPROVED' }] },
      'owner-anchor',
      verifier,
      '',
    );
    expect(decision.action).toBe('hold');
    expect(verifier).not.toHaveBeenCalled();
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

describe('PR commit list past the 250 ceiling', () => {
  const base = 'e'.repeat(40);
  const shaAt = (i: number) => i.toString(16).padStart(40, '0');
  type Options = {
    total?: number;
    prCommits?: (call: number) => number;
    prHead?: (call: number) => string;
    compareTotal?: number;
    pageFails?: number;
    shortPage?: number;
    duplicate?: boolean;
    dropFromCompare?: boolean;
  };
  function fixture(n: number, options: Options = {}) {
    const all = Array.from({ length: n }, (_, i) => shaAt(i + 1));
    const head = all[n - 1];
    const calls: string[][] = [];
    let prReads = 0;
    const run = (args: string[]) => {
      calls.push(args);
      const endpoint = args[1] ?? '';
      if (endpoint.endsWith('/pulls/91/commits')) return `${all.slice(0, 250).join('\n')}\n`;
      if (endpoint.endsWith('/pulls/91')) {
        prReads += 1;
        return JSON.stringify({
          base,
          head: options.prHead ? options.prHead(prReads) : head,
          commits: options.prCommits ? options.prCommits(prReads) : (options.total ?? n),
        });
      }
      if (endpoint.includes('/compare/')) {
        expect(endpoint).toContain(`/compare/${base}...${head}?per_page=100&page=`);
        const page = Number(endpoint.split('&page=')[1]);
        if (page === options.pageFails) throw new Error('HTTP 502');
        let shas = all.slice((page - 1) * 100, page * 100);
        if (page === options.shortPage) shas = shas.slice(1);
        if (options.duplicate && page === 2) shas = [shas[0], ...shas.slice(0, 99)];
        if (options.dropFromCompare && page === 1) shas = [shaAt(9999), ...shas.slice(1)];
        return JSON.stringify({ total: options.compareTotal ?? n, shas });
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    };
    return { all, calls, run };
  }

  it('returns a 249 commit list from the pulls endpoint alone', () => {
    const all = Array.from({ length: 249 }, (_, i) => shaAt(i + 1));
    const calls: string[][] = [];
    const shas = fetchPrCommitShas(91, target, (args: string[]) => {
      calls.push(args);
      return `${all.join('\n')}\n`;
    });
    expect(shas).toEqual(all);
    expect(calls).toHaveLength(1);
  });

  it.each([250, 251, 264, 612])('reads all %i commits through compare paging', (n) => {
    const { all, calls, run } = fixture(n);
    expect(fetchPrCommitShas(91, target, run)).toEqual(all);
    const comparePages = calls.filter((args) => (args[1] ?? '').includes('/compare/'));
    expect(comparePages).toHaveLength(Math.ceil(n / 100));
    expect(calls.filter((args) => (args[1] ?? '').endsWith('/pulls/91'))).toHaveLength(2);
    expect(calls.every((args) => !(args.includes('--method') || args.includes('-X')))).toBe(true);
  });

  it.each<[string, number, Options]>([
    ['a compare page fails', 264, { pageFails: 2 }],
    ['the last compare page fails', 264, { pageFails: 3 }],
    ['compare total disagrees with the PR count', 264, { compareTotal: 263 }],
    ['the PR count is understated', 264, { total: 263 }],
    ['the PR count is below the capped list', 264, { total: 249 }],
    ['a non-final page is short', 264, { shortPage: 1 }],
    ['the final page is short', 264, { shortPage: 3 }],
    ['a sha repeats across pages', 264, { duplicate: true }],
    ['compare omits a commit the pulls list returned', 264, { dropFromCompare: true }],
    [
      'the head moves during the read',
      264,
      { prHead: (call) => (call === 1 ? shaAt(264) : 'f'.repeat(40)) },
    ],
    [
      'the commit count moves during the read',
      264,
      { prCommits: (call) => (call === 1 ? 264 : 265) },
    ],
    ['the PR reports more than the bounded maximum', 264, { total: 5001 }],
  ])('fails closed when %s', (_name, n, options) => {
    const { run } = fixture(n, options);
    expect(() => fetchPrCommitShas(91, target, run)).toThrow('API ceiling');
  });

  it('fails closed on an invalid pull request record', () => {
    const run = (args: string[]) =>
      (args[1] ?? '').endsWith('/commits')
        ? `${Array.from({ length: 250 }, (_, i) => shaAt(i + 1)).join('\n')}\n`
        : JSON.stringify({ base: 'main', head: shaAt(250), commits: 264 });
    expect(() => fetchPrCommitShas(91, target, run)).toThrow('API ceiling');
  });

  it('fails closed on a malformed compare page', () => {
    const run = (args: string[]) => {
      const endpoint = args[1] ?? '';
      if (endpoint.endsWith('/commits'))
        return `${Array.from({ length: 250 }, (_, i) => shaAt(i + 1)).join('\n')}\n`;
      if (endpoint.endsWith('/pulls/91'))
        return JSON.stringify({ base, head: shaAt(264), commits: 264 });
      return 'not json';
    };
    expect(() => fetchPrCommitShas(91, target, run)).toThrow('API ceiling');
  });

  it('promotion coverage visits every one of 264 commits', () => {
    const { all, run } = fixture(264);
    const visited: string[] = [];
    const coverage = buildPromoteCoverage(91, target, (args: string[]) => {
      const endpoint = args[1] ?? '';
      const marker = `repos/${target}/commits/`;
      if (endpoint.startsWith(marker)) {
        // Parent count read: report a merge so coverage skips file reads.
        visited.push(endpoint.slice(marker.length));
        return '2';
      }
      return run(args);
    });
    expect(visited).toEqual(all);
    expect(coverage).toEqual([]);
  });

  it('promotion coverage throws (HOLD) when paging past the ceiling fails', () => {
    const { run } = fixture(264, { pageFails: 3 });
    expect(() => buildPromoteCoverage(91, target, run)).toThrow('API ceiling');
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
      receiptBody: 'controller-receipt',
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
    const discussion = {
      comments: [{ body, url: 'https://example.test/comment' }],
      reviews: [],
    };
    vi.stubEnv('REVIEW_RECEIPT_REPO', '');
    vi.stubEnv('REVIEW_RECEIPT_REF', '');
    vi.stubEnv('REVIEW_RECEIPT_SIGNERS', anchor);
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', 'different-fallback-anchor');
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', 'different-deprecated-anchor');
    expect(
      verifyPrOwnerRecord(data, 91, target, discussion, undefined, undefined, ''),
    ).toMatchObject({
      action: 'hold',
      reason: 'missing-review-receipt',
    });
    expect(
      verifyPrOwnerRecord(data, 91, target, discussion, undefined, undefined, body),
    ).toMatchObject({
      action: 'clear',
      kind: 'review-receipt',
    });
    expect(
      verifyPrOwnerRecord(
        { ...data, headRefOid: 'b'.repeat(40) },
        91,
        target,
        discussion,
        undefined,
        undefined,
        body,
      ),
    ).toMatchObject({ action: 'hold', reason: 'wrong-context' });
    expect(
      verifyPrOwnerRecord(
        data,
        91,
        target,
        {
          comments: [],
          reviews: [
            {
              body: '<!-- guardrail2-verdict: REQUEST-CHANGES -->',
              author: { login: 'reviewer' },
              submittedAt: '2026-09-30T01:00:00Z',
            },
          ],
        },
        undefined,
        undefined,
        body,
      ).kind,
    ).toBe('request-changes');
    expect(verifyPrOwnerRecord(data, 91, target, discussion, '', undefined, body).action).toBe(
      'hold',
    );
    vi.stubEnv('REVIEW_RECEIPT_SIGNERS', '');
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', undefined);
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', anchor);
    expect(
      verifyPrOwnerRecord(data, 91, target, discussion, undefined, undefined, body),
    ).toMatchObject({
      action: 'hold',
      reason: 'missing-owner-anchor',
    });
    vi.stubEnv('REVIEW_RECEIPT_REPO', '');
    vi.stubEnv('REVIEW_RECEIPT_REF', '');
    expect(verifyPrOwnerRecord(data, 91, target, discussion)).toMatchObject({
      action: 'hold',
      reason: 'receipt-mode-unset',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('review receipt lookup', () => {
  it('pins the object path to the repository, pull request and exact head', () => {
    expect(reviewReceiptObjectPath(target, 91, featureHead)).toBe(
      `receipts/${target}/91/${featureHead}`,
    );
    expect(reviewReceiptObjectPath(target, 91, 'b'.repeat(40))).not.toBe(
      reviewReceiptObjectPath(target, 91, featureHead),
    );
  });

  it('refuses a receipt ref that is the pull request head', () => {
    vi.stubEnv('REVIEW_RECEIPT_REPO', 'receipt-host/receipts');
    vi.stubEnv('REVIEW_RECEIPT_REF', featureHead);
    const ghImpl = vi.fn(() => 'planted');
    expect(fetchReviewReceipt(target, 91, featureHead, ghImpl)).toEqual({
      body: '',
      reason: 'receipt-ref-is-head',
    });
    expect(ghImpl).not.toHaveBeenCalled();
  });

  it('does not call the receipt host while receipt mode is unset', () => {
    vi.stubEnv('REVIEW_RECEIPT_REPO', '');
    vi.stubEnv('REVIEW_RECEIPT_REF', '');
    const ghImpl = vi.fn(() => 'comment-override');
    expect(fetchReviewReceipt(target, 91, featureHead, ghImpl)).toEqual({
      body: '',
      reason: 'receipt-mode-unset',
    });
    expect(ghImpl).not.toHaveBeenCalled();
  });

  it('reads only the exact-head object and ignores a comment body', () => {
    vi.stubEnv('REVIEW_RECEIPT_REPO', 'receipt-host/receipts');
    vi.stubEnv('REVIEW_RECEIPT_REF', 'receipts');
    const ghImpl = vi.fn((args: string[]) => {
      expect(args.join(' ')).toContain(`receipts/${target}/91/${featureHead}`);
      expect(args.join(' ')).not.toContain('b'.repeat(40));
      return 'exact-head-receipt';
    });
    expect(fetchReviewReceipt(target, 91, featureHead, ghImpl)).toEqual({
      body: 'exact-head-receipt',
      reason: '',
    });
  });
});

describe('receipt mode fails closed', () => {
  const data = {
    author: { login: 'owner' },
    labels: [{ name: CLEAR_LABEL }],
    headRefOid: featureHead,
  };
  const discussion = { comments: [], reviews: [] };
  const malformedReceiptModes = [
    ['not-a-repo', 'receipts'],
    ['off', 'receipts'],
    ['owner/repo/extra', 'receipts'],
    ['owner/repo', ''],
    ['', 'receipts'],
    ['owner/repo', '../receipts'],
    ['owner/repo', 'receipts?raw=1'],
    ['bad repo/name', 'receipts'],
    ['owner/repo', 'has space'],
    ['   ', 'receipts'],
  ] as const;

  it.each(malformedReceiptModes)(
    'holds unrecognized or malformed receipt mode repo=%j ref=%j',
    (repo, ref) => {
      vi.stubEnv('REVIEW_RECEIPT_REPO', repo);
      vi.stubEnv('REVIEW_RECEIPT_REF', ref);
      const ghImpl = vi.fn(() => 'should-not-load');
      expect(buildReviewReceiptRequest(target, 91, featureHead)).toMatchObject({
        enabled: false,
        reason: 'invalid-receipt-mode',
        path: '',
        url: '',
      });
      expect(fetchReviewReceipt(target, 91, featureHead, ghImpl)).toEqual({
        body: '',
        reason: 'invalid-receipt-mode',
      });
      expect(ghImpl).not.toHaveBeenCalled();
      expect(verifyPrOwnerRecord(data, 91, target, discussion)).toMatchObject({
        action: 'hold',
        reason: 'invalid-receipt-mode',
      });
    },
  );
});

describe('oversized and misbound receipts fail closed', () => {
  let keyDir = '';
  let anchor = '';
  const data = {
    author: { login: 'owner' },
    labels: [{ name: CLEAR_LABEL }],
    headRefOid: featureHead,
  };
  const discussion = { comments: [], reviews: [] };

  beforeAll(() => {
    keyDir = mkdtempSync(join(tmpdir(), 'receipt-binding-fixture-'));
    const key = join(keyDir, 'owner');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
    anchor = `owner@revealui.com ${readFileSync(`${key}.pub`, 'utf8')}`;
  });

  afterAll(() => {
    if (keyDir) rmSync(keyDir, { recursive: true, force: true });
  });

  function signedReceipt(context: { repo: string; pr: number; head: string }): string {
    const expires = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const payload = buildOwnerOverridePayload({ ...context, gate: 'sec-review' }, expires);
    const payloadPath = join(
      keyDir,
      `payload-${context.repo.split('/').join('-')}-${String(context.pr)}-${context.head}`,
    );
    writeFileSync(payloadPath, payload);
    execFileSync(
      'ssh-keygen',
      ['-Y', 'sign', '-f', join(keyDir, 'owner'), '-n', 'revealfleet-override', payloadPath],
      { stdio: 'pipe' },
    );
    return buildOwnerOverrideComment(payload, readFileSync(`${payloadPath}.sig`, 'utf8'));
  }

  function useAllowedSigner(): void {
    vi.stubEnv('REVIEW_RECEIPT_SIGNERS', anchor);
    vi.stubEnv('REVEALFLEET_OVERRIDE_SIGNERS', 'different-fallback-anchor');
    vi.stubEnv('REVFLEET_OVERRIDE_SIGNERS', 'different-deprecated-anchor');
  }

  it('holds a receipt larger than the loader size limit', () => {
    useAllowedSigner();
    vi.stubEnv('REVIEW_RECEIPT_REPO', 'receipt-host/receipts');
    vi.stubEnv('REVIEW_RECEIPT_REF', 'receipts');
    const body = signedReceipt({ repo: target, pr: 91, head: featureHead });
    expect(body.length).toBeLessThanOrEqual(REVIEW_RECEIPT_MAX_BYTES);
    const oversized = `${body}${'x'.repeat(REVIEW_RECEIPT_MAX_BYTES - body.length + 1)}`;
    expect(oversized.length).toBe(REVIEW_RECEIPT_MAX_BYTES + 1);
    const ghImpl = vi.fn(() => oversized);
    expect(fetchReviewReceipt(target, 91, featureHead, ghImpl)).toEqual({
      body: '',
      reason: 'invalid-review-receipt',
    });
    expect(
      verifyPrOwnerRecord(data, 91, target, discussion, undefined, undefined, body),
    ).toMatchObject({ action: 'clear', kind: 'review-receipt' });
    const decision = verifyPrOwnerRecord(
      data,
      91,
      target,
      discussion,
      undefined,
      undefined,
      oversized,
    );
    expect(decision.action).toBe('hold');
    expect(decision.kind).not.toBe('review-receipt');
  });

  it('holds a valid allowed-signer receipt for a different repository', () => {
    useAllowedSigner();
    const otherRepo = 'other-org/other-repo';
    const foreign = signedReceipt({ repo: otherRepo, pr: 91, head: featureHead });
    expect(
      verifyPrOwnerRecord(data, 91, otherRepo, discussion, undefined, undefined, foreign),
    ).toMatchObject({ action: 'clear', kind: 'review-receipt' });
    expect(
      verifyPrOwnerRecord(data, 91, target, discussion, undefined, undefined, foreign),
    ).toMatchObject({ action: 'hold', reason: 'wrong-context' });
  });

  it('holds a valid allowed-signer receipt for a different pull request', () => {
    useAllowedSigner();
    const foreign = signedReceipt({ repo: target, pr: 92, head: featureHead });
    expect(
      verifyPrOwnerRecord(data, 92, target, discussion, undefined, undefined, foreign),
    ).toMatchObject({ action: 'clear', kind: 'review-receipt' });
    expect(
      verifyPrOwnerRecord(data, 91, target, discussion, undefined, undefined, foreign),
    ).toMatchObject({ action: 'hold', reason: 'wrong-context' });
  });
});

describe('promotion coverage reads feature receipts with the receipt token', () => {
  const { receiptRunnerFor, ghReceipt } = require('../security-review-gate.cjs');
  const sha = 'b'.repeat(40);
  const receiptPath = `receipts/${target}/91/${featureHead}`;

  function run(receiptToken: string) {
    const calls: Array<{ args: string[]; token: unknown }> = [];
    const ghImpl = (args: string[], token?: unknown) => {
      calls.push({ args, token });
      if (args[0] === 'pr')
        return JSON.stringify({
          labels: [],
          author: { login: 'owner' },
          headRefOid: featureHead,
          mergedAt: '2026-11-29T01:00:00Z',
        });
      const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
      if (endpoint.includes(receiptPath)) {
        // The private receipts repository 404s unless the receipt token is used.
        if (token !== 'receipt-token') throw new Error('HTTP 404');
        return 'exact-head-receipt';
      }
      if (endpoint.includes('/commits/') && endpoint.includes('/pulls?'))
        return JSON.stringify([
          [
            {
              number: 91,
              merged_at: '2026-11-29T01:00:00Z',
              base: { repo: { full_name: target } },
              head: { sha: featureHead },
            },
          ],
        ]);
      if (endpoint.includes('/comments?') || endpoint.includes('/reviews?')) return '[[]]';
      if (endpoint.endsWith('/commits')) return `${sha}\n`;
      throw new Error(`unexpected endpoint ${endpoint}`);
    };
    vi.stubEnv('REVIEW_RECEIPT_REPO', 'receipt-host/receipts');
    vi.stubEnv('REVIEW_RECEIPT_REF', 'receipts');
    vi.stubEnv('REVIEW_RECEIPT_TOKEN', receiptToken);
    const rows = fetchCommitPulls(sha, target, 99, ghImpl, {
      allowedSigners: 'anchor',
      verifyImpl: ({ comments }: { comments: Array<{ body: string }> }) =>
        comments[0]?.body === 'exact-head-receipt' ? { ok: true } : { ok: false, reason: 'bad' },
    });
    return { rows, calls };
  }

  it('covers the commits of a merged feature pull request with a valid receipt at its head', () => {
    const { rows, calls } = run('receipt-token');
    expect(rows).toEqual([{ number: 91, hasVerdict: true }]);
    const receiptCall = calls.find((call) => call.args.some((arg) => arg.includes(receiptPath)));
    expect(receiptCall?.token).toBe('receipt-token');
  });

  it('does not cover the commits when the receipt read is refused', () => {
    expect(run('').rows).toEqual([{ number: 91, hasVerdict: false }]);
  });

  it('swaps the plain gh wrapper for the token-aware receipt runner', () => {
    expect(receiptRunnerFor(undefined)).toBe(ghReceipt);
    const injected = () => '';
    expect(receiptRunnerFor(injected)).toBe(injected);
  });
});

describe('receipt token under workflow_run', () => {
  const { receiptTokenHold } = require('../security-review-gate.cjs');
  const script = fileURLToPath(new URL('../security-review-gate.cjs', import.meta.url));

  it('holds with a clear reason when the token is empty under workflow_run', () => {
    for (const token of ['', '   ', undefined]) {
      const reason = receiptTokenHold({
        GITHUB_EVENT_NAME: 'workflow_run',
        REVIEW_RECEIPT_TOKEN: token,
      });
      expect(reason).toMatch(/^HOLD: REVIEW_RECEIPT_TOKEN is empty/);
    }
    expect(
      receiptTokenHold({
        GITHUB_EVENT_NAME: 'workflow_run',
        REVIEW_RECEIPT_TOKEN: 'receipt-token',
      }),
    ).toBe('');
    expect(receiptTokenHold({ GITHUB_EVENT_NAME: 'pull_request', REVIEW_RECEIPT_TOKEN: '' })).toBe(
      '',
    );
  });

  it('fails the gate run instead of passing or skipping', () => {
    const result = spawnSync(process.execPath, [script, '--pr', '1', '--repo', target], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'workflow_run',
        REVIEW_RECEIPT_TOKEN: '',
        GH_TOKEN: '',
      },
      timeout: 20000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('HOLD: REVIEW_RECEIPT_TOKEN is empty');
    expect(result.stdout).not.toContain('no review gate');
  });
});
