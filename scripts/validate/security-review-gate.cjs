#!/usr/bin/env node
// security-review-gate.cjs — review-before-merge gate for security-sensitive PRs.
//
// Policy: a pull request that touches a security-sensitive surface must carry a
// review-controller receipt bound to its exact head before merge. The receipt
// is the existing owner SSHSIG envelope, verified by the shared comment
// verifier, and it is loaded from the configured receipt object. Pull request
// comments are not a receipt. PRs that do not touch such a surface pass
// immediately, so this check is safe to require on every PR.
//
// A live guardrail-2 REQUEST-CHANGES verdict OVERRIDES the label. Verdicts are
// posted as comments/reviews carrying a machine-parseable marker
// (`<!-- guardrail2-verdict: REQUEST-CHANGES -->` / `... APPROVE -->`); the shared
// guardrail2-verdict.cjs parser decides hold/clear. This closes the revealui#1910
// miss, where sec-review:approved was applied against an outstanding REQUEST-CHANGES
// and the gate — which only checked the label — cleared it anyway.
//
//   --pr <N>        Inspect PR #N via `gh` (files + labels + reviewDecision).
//   --repo <o/r>    Target repo for --pr; defaults to the repo inferred from
//                   the current directory.
//   --expect-head <sha>  With --pr: hold unless the PR head is this sha at
//                   the start and at the end of the evaluation.
//   --diff <base>   Offline: classify the current branch's changed files vs
//                   <base> (git only; cannot see review state).
//   (default)       --diff origin/test.
//
// Exit 0 = no security-sensitive change, or an exact-head review receipt.
// Exit 1 = HOLD (live reviewer rejection, missing/invalid receipt, or incomplete evidence).
//
// Uses the existing shared gates resolver/build and OpenSSH verification.
// No local signing, private-key handling, or label-only grant.
//
// SECURITY_PATHS source of truth (GAP-404): scripts/validate/security-paths.shared.json
// Widen shared surfaces there only. The fleet checker vendors a copy of that
// file and adds a fleet-only overlay — never hand-edit a second full list.

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { evaluateGuardrail2 } = require('./guardrail2-verdict.cjs');
const { resolveGatesModule } = require('./gates-resolver.cjs');

/**
 * Load revealui security path markers from the single editable source
 * (GAP-404). The fleet checker (.jv) loads this same file + a fleet-only
 * overlay; never hand-edit a second copy of the shared list.
 */
function loadSharedSecurityPaths() {
  const file = path.join(__dirname, 'security-paths.shared.json');
  const raw = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.markers) || data.markers.length === 0) {
    throw new Error(
      `security-paths.shared.json must export a non-empty "markers" array (${file})`,
    );
  }
  for (const m of data.markers) {
    if (typeof m !== 'string' || m.length === 0) {
      throw new Error(`security-paths.shared.json marker must be a non-empty string: ${m}`);
    }
  }
  return data.markers;
}

// A changed file is security-sensitive if its path contains ANY of these
// substrings. Deliberately broad — money, identity, credential, code-exec,
// and stored-content surfaces. Source: security-paths.shared.json (GAP-404).
const SECURITY_PATHS = loadSharedSecurityPaths();

// These labels are request signals only; none grants clearance.
const SEC_REVIEW_LABELS = new Set([
  'sec-review:approved',
  'security-reviewed',
  'coordinator-approved',
]);

const REVIEW_RECEIPT_ROOT = 'receipts';
const REVIEW_RECEIPT_MAX_BYTES = 65536;
const RECEIPT_GATE_ID = 'sec-review';

function isReceiptToken(value, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return false;
  if (value.includes('..')) return false;
  for (const c of value) {
    const code = c.codePointAt(0);
    const digit = code >= 48 && code <= 57;
    const upper = code >= 65 && code <= 90;
    const lower = code >= 97 && code <= 122;
    if (!(digit || upper || lower || c === '-' || c === '_' || c === '.' || c === '/')) return false;
  }
  return true;
}

function isReceiptRepo(value) {
  if (!isReceiptToken(value, 200)) return false;
  const slash = value.indexOf('/');
  return slash > 0 && slash === value.lastIndexOf('/') && slash < value.length - 1;
}

function isReceiptHead(value) {
  if (typeof value !== 'string' || value.length !== 40) return false;
  for (const c of value) {
    const code = c.codePointAt(0);
    const digit = code >= 48 && code <= 57;
    const lower = code >= 97 && code <= 102;
    if (!(digit || lower)) return false;
  }
  return true;
}

function receiptSigners(env = process.env) {
  const dedicated = String(env.REVIEW_RECEIPT_SIGNERS || '').trim();
  if (dedicated) return dedicated;
  return String(env.REVEALFLEET_OVERRIDE_SIGNERS || '').trim();
}

function receiptModeConfig(env = process.env) {
  const repo = String(env.REVIEW_RECEIPT_REPO || '').trim();
  const ref = String(env.REVIEW_RECEIPT_REF || '').trim();
  const signers = receiptSigners(env);
  if (!repo && !ref) return { enabled: false, repo: '', ref: '', signers, reason: 'receipt-mode-unset' };
  if (!isReceiptRepo(repo) || !isReceiptToken(ref, 200) || ref.includes('?')) {
    return { enabled: false, repo: '', ref: '', signers, reason: 'invalid-receipt-mode' };
  }
  return { enabled: true, repo, ref, signers, reason: '' };
}

function reviewReceiptObjectPath(targetRepo, prNumber, head) {
  const pr = Number(prNumber);
  if (!isReceiptRepo(targetRepo) || !Number.isSafeInteger(pr) || pr <= 0 || !isReceiptHead(head)) return '';
  const slash = targetRepo.indexOf('/');
  return [REVIEW_RECEIPT_ROOT, targetRepo.slice(0, slash), targetRepo.slice(slash + 1), String(pr), head].join('/');
}

function buildReviewReceiptRequest(targetRepo, prNumber, head, env = process.env) {
  const mode = receiptModeConfig(env);
  if (!mode.enabled) return { enabled: false, reason: mode.reason, path: '', url: '', signers: mode.signers };
  if (mode.ref === head) return { enabled: false, reason: 'receipt-ref-is-head', path: '', url: '', signers: mode.signers };
  const objectPath = reviewReceiptObjectPath(targetRepo, prNumber, head);
  if (!objectPath) return { enabled: false, reason: 'invalid-receipt-context', path: '', url: '', signers: mode.signers };
  const apiPath = `repos/${mode.repo}/contents/${objectPath}?ref=${encodeURIComponent(mode.ref)}`;
  return {
    enabled: true,
    reason: '',
    path: apiPath,
    url: `https://api.github.com/${apiPath}`,
    signers: mode.signers,
  };
}

function ghReceipt(args, token) {
  const env = { ...process.env };
  if (token) env.GH_TOKEN = token;
  return execFileSync('gh', args, {
    encoding: 'utf8',
    timeout: 15000,
    env,
    maxBuffer: REVIEW_RECEIPT_MAX_BYTES + 1024,
  });
}

function fetchReviewReceipt(targetRepo, prNumber, head, ghImpl, env = process.env) {
  const request = buildReviewReceiptRequest(targetRepo, prNumber, head, env);
  if (!request.enabled) return { body: '', reason: request.reason };
  const token = String(env.REVIEW_RECEIPT_TOKEN || '').trim();
  const run = ghImpl || ghReceipt;
  try {
    const body = run(['api', '--header', 'Accept: application/vnd.github.raw', request.path], token);
    if (typeof body !== 'string' || body.length === 0 || body.length > REVIEW_RECEIPT_MAX_BYTES) {
      return { body: '', reason: 'invalid-review-receipt' };
    }
    return { body, reason: '' };
  } catch {
    return { body: '', reason: 'missing-review-receipt' };
  }
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 15000 });
}

/**
 * Runner for receipt object reads. The plain `gh` wrapper ignores the receipt
 * token, so it is swapped for the token-aware ghReceipt path; an injected test
 * runner is kept as is and receives the token as its second argument.
 */
function receiptRunnerFor(ghImpl) {
  return !ghImpl || ghImpl === gh ? ghReceipt : ghImpl;
}

/**
 * Under workflow_run the receipt token is required. Dependabot-triggered runs
 * and misconfigured repositories get no repository secrets, and without the
 * token every receipt read 404s against the private receipts repository. The
 * gate holds with a clear reason instead of passing or skipping.
 */
function receiptTokenHold(env = process.env) {
  if (String(env.GITHUB_EVENT_NAME || '') !== 'workflow_run') return '';
  if (String(env.REVIEW_RECEIPT_TOKEN || '').trim()) return '';
  return 'HOLD: REVIEW_RECEIPT_TOKEN is empty in this workflow_run job, so review receipts cannot be read. Runs without repository secrets (for example Dependabot-triggered runs) do not pass or skip this gate.';
}

/**
 * The REST list-files endpoint stops at 3000 files. A diff at (or past) that
 * ceiling cannot be classified honestly, so `hitsForFiles` fails closed there.
 */
const MAX_CLASSIFIABLE_FILES = 3000;

/**
 * Full changed-file list for a PR, paginated. `gh pr view --json files` caps at
 * 100 entries with no pagination, which let a 600+-file promotion be classified
 * from a truncated window that happened to contain none of its security paths.
 * The `{owner}/{repo}` placeholders resolve from the current directory's repo
 * when no --repo was passed. Injectable `ghImpl` exists for the unit test.
 */
function fetchPrFiles(prNumber, repo, ghImpl) {
  const run =
    ghImpl ||
    ((args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 }));
  const path = `repos/${repo || '{owner}/{repo}'}/pulls/${prNumber}/files`;
  const out = run(['api', path, '--paginate', '--jq', '.[].filename']);
  return out.split('\n').filter((line) => line.length > 0);
}

/**
 * Classification wrapper that fails closed at the API ceiling: a file list the
 * endpoint may have truncated is treated as security-sensitive unconditionally.
 */
function hitsForFiles(files) {
  if (files.length >= MAX_CLASSIFIABLE_FILES) {
    return ['(file list at the API ceiling — unclassifiable, failing closed)'];
  }
  return classifyFiles(files);
}

function classifyFiles(files) {
  const hits = [];
  for (const f of files) {
    for (const marker of SECURITY_PATHS) {
      if (f.includes(marker)) {
        hits.push(f);
        break;
      }
    }
  }
  return hits;
}

/** Labels and reviews do not grant clearance. Only an exact-head receipt does. */
function decideReviewGate({ verdict, ownerVerification = { ok: false } }) {
  if (verdict && verdict.status === 'hold') {
    return { action: 'hold', kind: 'request-changes', reviewer: verdict.reviewer, timestamp: verdict.timestamp };
  }
  if (ownerVerification.ok === true) return { action: 'clear', kind: 'review-receipt', url: ownerVerification.url };
  return { action: 'hold', kind: 'no-review-receipt', reason: ownerVerification.reason || 'missing-review-receipt' };
}

/** REST pagination supplies complete discussion history, or throws closed. */
function fetchPrDiscussion(prNumber, repo, ghImpl = gh) {
  function list(kind) {
    const endpoint = kind === 'comments' ? `issues/${prNumber}/comments` : `pulls/${prNumber}/reviews`;
    const pages = JSON.parse(ghImpl(['api', `repos/${repo}/${endpoint}?per_page=100`, '--paginate', '--slurp']));
    if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw new Error('invalid paginated discussion response');
    const rows = pages.flat();
    if (rows.length > 1000 || rows.some((row) => !row || typeof row.body !== 'string')) throw new Error('unbounded or invalid discussion response');
    return rows.map((row) => ({ body: row.body, url: row.html_url, author: { login: row.user?.login || '' }, createdAt: row.created_at, submittedAt: row.submitted_at }));
  }
  return { comments: list('comments'), reviews: list('reviews') };
}

function verifyPrOwnerRecord(data, prNumber, repo, discussion, allowedSigners, verifyImpl, receiptBody) {
  const verdict = evaluateGuardrail2({ ...discussion, authorLogin: data.author?.login || '' });
  if (verdict.status === 'hold') return decideReviewGate({ verdict });
  const loaded = typeof receiptBody === 'string'
    ? (receiptBody.length > 0 ? { body: receiptBody, reason: '' } : { body: '', reason: 'missing-review-receipt' })
    : fetchReviewReceipt(repo, prNumber, data.headRefOid);
  const signers = typeof allowedSigners === 'string' ? allowedSigners : receiptSigners();
  if (!loaded.body) return decideReviewGate({ verdict, ownerVerification: { ok: false, reason: loaded.reason || 'missing-review-receipt' } });
  const verifier = verifyImpl || resolveGatesModule()?.verifyOwnerOverrideComments;
  if (typeof verifier !== 'function') throw new Error('shared owner-signature verifier unavailable');
  // Discussion comments stay out of this call. The receipt text is the only envelope.
  const ownerVerification = verifier({
    comments: [{ body: loaded.body }],
    allowedSigners: signers,
    expected: { repo, pr: Number(prNumber), head: data.headRefOid, gate: RECEIPT_GATE_ID },
  });
  return decideReviewGate({ verdict, ownerVerification });
}

/**
 * GAP-458: a test → main promote re-presents feature diffs. The gate must
 * verify upstream verdicts mechanically, not re-ask for a human review of
 * already-cleared code.
 */
function isPromotePr(baseRefName, headRefName) {
  return baseRefName === 'main' && headRefName === 'test';
}

/**
 * Pure coverage decision for promote PRs (unit-tested).
 *
 * @param {Array<{ sha: string, shortSha?: string, prs: Array<{ number: number, hasVerdict: boolean }> }>} coverage
 *   One entry per security-touching commit in the promote batch.
 * @returns {{ action: 'clear' | 'hold', kind: string, uncovered?: string[], coveredCount?: number }}
 */
function decidePromoteUpstreamCoverage(coverage) {
  if (!Array.isArray(coverage) || coverage.length === 0) {
    return { action: 'hold', kind: 'no-security-commits' };
  }
  const uncovered = [];
  for (const entry of coverage) {
    const prs = entry.prs || [];
    const covered = prs.some((pr) => pr && pr.hasVerdict === true);
    if (!covered) {
      uncovered.push(entry.shortSha || (entry.sha ? entry.sha.slice(0, 7) : 'unknown'));
    }
  }
  if (uncovered.length === 0) {
    return { action: 'clear', kind: 'upstream-verdict', coveredCount: coverage.length };
  }
  return { action: 'hold', kind: 'uncovered-commits', uncovered };
}

/** Promotion coverage requires merged source and the identical signed door. */
function prRecordHasVerdict({ merged = false, ...decision }) {
  return merged === true && decideReviewGate(decision).action === 'clear';
}

/** pulls/{n}/commits returns at most this many commits, even when paginated. */
const PR_COMMIT_LIST_CEILING = 250;
/** Upper bound for the compare read past the ceiling. Larger lists hold. */
const MAX_PR_COMMITS = 5000;
const COMPARE_PAGE_SIZE = 100;

/**
 * List commit SHAs on a PR (paginated). Injectable ghImpl for tests.
 * Below the 250 ceiling the pulls list is complete and is returned as is. At
 * the ceiling the list is re-read from the compare API, which pages past 250,
 * and is accepted only when it is provably complete (see fetchFullPrCommitShas).
 */
function fetchPrCommitShas(prNumber, repo, ghImpl) {
  const run =
    ghImpl ||
    ((args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 }));
  const target = repo || '{owner}/{repo}';
  const out = run(['api', `repos/${target}/pulls/${prNumber}/commits`, '--paginate', '--jq', '.[].sha']);
  const shas = out.split('\n').filter((line) => line.length > 0);
  if (shas.length < PR_COMMIT_LIST_CEILING) return shas;
  return fetchFullPrCommitShas(prNumber, target, run, shas);
}

/**
 * Full commit list for a PR at or past the 250 ceiling. Fails closed (throws)
 * unless every check holds: the PR reports a base, a head and a commit count;
 * every compare page parses and reports that same total; every sha is a unique
 * full sha; the list length equals the PR count and contains the head and all
 * shas the capped pulls list returned; and the PR base, head and count are
 * unchanged after the read. A throw is a HOLD in every caller.
 */
function fetchFullPrCommitShas(prNumber, target, run, capped) {
  const fail = (why) => {
    throw new Error(`PR commit list reached the API ceiling and could not be fully verified (${why}); signed coverage cannot be established`);
  };
  const readJson = (args) => {
    let text;
    try {
      text = run(args);
    } catch {
      fail('API error');
    }
    try {
      return JSON.parse(text);
    } catch {
      return fail('unparseable API response');
    }
  };
  const readPr = () => {
    const pr = readJson(['api', `repos/${target}/pulls/${prNumber}`, '--jq', '{base: .base.sha, head: .head.sha, commits: .commits}']);
    if (!pr || !isReceiptHead(pr.base) || !isReceiptHead(pr.head) || !Number.isSafeInteger(pr.commits)) fail('invalid pull request record');
    return pr;
  };
  const pr = readPr();
  if (pr.commits < capped.length || pr.commits < PR_COMMIT_LIST_CEILING) fail('commit count below the capped list');
  if (pr.commits > MAX_PR_COMMITS) fail(`more than ${MAX_PR_COMMITS} commits`);
  const shas = [];
  const seen = new Set();
  const pages = Math.ceil(pr.commits / COMPARE_PAGE_SIZE);
  for (let page = 1; page <= pages; page += 1) {
    const body = readJson(['api', `repos/${target}/compare/${pr.base}...${pr.head}?per_page=${COMPARE_PAGE_SIZE}&page=${page}`, '--jq', '{total: .total_commits, shas: [.commits[].sha]}']);
    if (!body || body.total !== pr.commits || !Array.isArray(body.shas)) fail('compare total does not match the pull request');
    if (page < pages && body.shas.length !== COMPARE_PAGE_SIZE) fail('short compare page');
    for (const sha of body.shas) {
      if (!isReceiptHead(sha) || seen.has(sha)) fail('invalid or repeated sha');
      seen.add(sha);
      shas.push(sha);
    }
  }
  if (shas.length !== pr.commits || !seen.has(pr.head)) fail('compare list is incomplete');
  if (capped.some((sha) => !seen.has(sha))) fail('compare list is missing a listed commit');
  const after = readPr();
  if (after.base !== pr.base || after.head !== pr.head || after.commits !== pr.commits) fail('pull request moved during the read');
  return shas;
}

/**
 * Files changed in one commit. Injectable ghImpl for tests.
 */
function fetchCommitFiles(sha, repo, ghImpl) {
  const run =
    ghImpl ||
    ((args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 }));
  const path = `repos/${repo || '{owner}/{repo}'}/commits/${sha}?per_page=100`;
  const out = run(['api', path, '--paginate', '--jq', '.files[]?.filename']);
  return out.split('\n').filter((line) => line.length > 0);
}

/**
 * Associated PRs for a commit (excluding the promote PR itself).
 */
function fetchCommitPulls(sha, repo, excludePrNumber, ghImpl = gh, options = {}) {
  const pages = JSON.parse(ghImpl(['api', `repos/${repo}/commits/${sha}/pulls?per_page=100`, '--paginate', '--slurp']));
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw new Error('invalid associated PR response');
  const records = pages.flat();
  if (records.length > 1000) throw new Error('associated PR limit');
  const rows = [];
  const cache = options.cache || new Map();
  for (const associated of records) {
    const number = associated.number;
    if (!Number.isSafeInteger(number) || number <= 0 || number === Number(excludePrNumber) || !associated.merged_at || associated.base?.repo?.full_name !== repo) continue;
    if (!cache.has(number)) {
      const data = JSON.parse(ghImpl(['pr', 'view', String(number), '--repo', repo, '--json', 'labels,author,headRefOid,mergedAt']));
      const discussion = fetchPrDiscussion(number, repo, ghImpl);
      const receiptBody = Object.hasOwn(options, 'receiptBody')
        ? options.receiptBody
        : fetchReviewReceipt(repo, number, data.headRefOid, options.receiptGhImpl || receiptRunnerFor(ghImpl)).body;
      const decision = verifyPrOwnerRecord(data, number, repo, discussion, options.allowedSigners, options.verifyImpl, receiptBody);
      cache.set(number, { head: data.headRefOid, merged: Boolean(data.mergedAt), decision, commits: fetchPrCommitShas(number, repo, ghImpl) });
    }
    const record = cache.get(number);
    rows.push({ number, hasVerdict: record.merged && record.head === associated.head?.sha && record.commits.includes(sha) && record.decision.action === 'clear' });
  }
  return rows;
}

/**
 * Parent count for a commit (merge commits have 2+). Injectable ghImpl.
 */
function fetchCommitParentCount(sha, repo, ghImpl) {
  const run =
    ghImpl ||
    ((args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024 }));
  const path = `repos/${repo || '{owner}/{repo}'}/commits/${sha}`;
  const out = run(['api', path, '--jq', '.parents | length']);
  const n = Number(String(out).trim());
  return Number.isFinite(n) ? n : 1;
}

/**
 * Build coverage rows for a promote PR: security-touching commits and whether
 * each traces to an upstream PR with a recorded sec-review verdict.
 * Injectable ghImpl for unit tests.
 *
 * Merge commits are skipped: `git show merge` lists the entire other-side tree
 * as "changed", which re-attributes already-cleared feature files (e.g. a
 * `merge origin/test into feat/…` after GAP-444 landed) to a commit that is
 * not linked to the feature PR and has no sec-review label. Security deltas
 * still appear on the non-merge feature commits that actually authored them.
 */
function buildPromoteCoverage(prNumber, repo, ghImpl, options = {}) {
  const cache = new Map();
  const shas = fetchPrCommitShas(prNumber, repo, ghImpl);
  const coverage = [];
  for (const sha of shas) {
    try {
      if (fetchCommitParentCount(sha, repo, ghImpl) > 1) {
        continue;
      }
    } catch {
      // Unknown parent count — keep evaluating the commit (fail closed on files).
    }
    let files;
    try {
      files = fetchCommitFiles(sha, repo, ghImpl);
    } catch {
      // Fail closed: unknown files → treat as security-touching so we demand a covering PR
      files = ['packages/auth/unknown'];
    }
    if (hitsForFiles(files).length === 0) continue;
    let prs;
    try {
      prs = fetchCommitPulls(sha, repo, prNumber, ghImpl, { ...options, cache });
    } catch {
      prs = [];
    }
    coverage.push({
      sha,
      shortSha: sha.slice(0, 7),
      prs,
    });
  }
  return coverage;
}

function runPrMode(prNumber, repo, expectHead = '') {
  const tokenHold = receiptTokenHold();
  if (tokenHold) {
    process.stderr.write(`${tokenHold}\n`);
    process.exitCode = 1;
    return;
  }
  let target = repo;
  try {
    target = repo || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
    const data = JSON.parse(gh(['pr', 'view', prNumber, '--repo', target, '--json', 'labels,title,author,headRefOid,baseRefName,headRefName,isCrossRepository']));
    if (expectHead && data.headRefOid !== expectHead) {
      process.stderr.write(`HOLD: PR #${prNumber} head is not the expected head ${expectHead}; re-evaluate on the current head.\n`);
      process.exitCode = 1;
      return;
    }
    const hits = hitsForFiles(fetchPrFiles(prNumber, target));
    if (hits.length === 0) {
      process.stdout.write(`PR #${prNumber}: no security-sensitive files touched — no review gate.\n`);
      process.exitCode = 0;
      return;
    }
    const discussion = fetchPrDiscussion(prNumber, target);
    const decision = verifyPrOwnerRecord(data, prNumber, target, discussion);
    if (decision.action === 'clear') {
      process.stdout.write(`PR #${prNumber}: verified review-controller receipt for the exact head.\n`);
      process.exitCode = 0;
      return;
    }
    if (decision.kind === 'request-changes') {
      process.stderr.write(`HOLD: live REQUEST-CHANGES by ${decision.reviewer || 'unknown'} at ${decision.timestamp || 'unknown time'}. A review receipt cannot clear it.\n`);
      process.exitCode = 1;
      return;
    }
    if (data.isCrossRepository === false && isPromotePr(data.baseRefName, data.headRefName)) {
      const upstream = decidePromoteUpstreamCoverage(buildPromoteCoverage(prNumber, target));
      if (upstream.action === 'clear') {
        process.stdout.write(`PR #${prNumber}: ${upstream.coveredCount} security commits have exact-head review receipts on their merged features.\n`);
        process.exitCode = 0;
        return;
      }
      process.stderr.write(`HOLD: feature commits lack an exact-head review receipt: ${(upstream.uncovered || []).join(', ') || upstream.kind}.\n`);
    }
    process.stderr.write(`HOLD: PR #${prNumber} has no review-controller receipt for its exact head (${decision.reason || decision.kind}). Labels, reviews, and comment signatures do not clear it.\n`);
    process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`HOLD — security review evidence unavailable: ${error instanceof Error ? error.message : 'unknown failure'}.\n`);
    process.exitCode = 1;
  } finally {
    // A clear result binds to the head it was computed for. If the head moved
    // while the gate ran, the result is withdrawn and a newer run decides.
    if (expectHead && process.exitCode === 0 && !headStillMatches(prNumber, target, expectHead)) {
      process.stderr.write(`HOLD: PR #${prNumber} head moved during evaluation; re-evaluate on the current head.\n`);
      process.exitCode = 1;
    }
  }
}

function headStillMatches(prNumber, target, expectHead, ghImpl = gh) {
  try {
    const head = ghImpl(['pr', 'view', String(prNumber), '--repo', target, '--json', 'headRefOid', '--jq', '.headRefOid']).trim();
    return head === expectHead;
  } catch {
    return false;
  }
}

function parseExpectHead(argv) {
  const idx = argv.indexOf('--expect-head');
  if (idx === -1) return '';
  const value = argv[idx + 1] || '';
  if (!/^[0-9a-f]{40}$/.test(value)) {
    process.stderr.write('security-review-gate: --expect-head needs a full 40 character sha.\n');
    process.exit(2);
  }
  return value;
}

function runDiffMode(base) {
  let out;
  try {
    out = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], {
      encoding: 'utf8',
      timeout: 5000,
    });
  } catch (err) {
    process.stderr.write(
      `security-review-gate: git diff vs ${base} failed (${err instanceof Error ? err.message : 'unknown'}).\n`,
    );
    process.exit(2);
  }
  const files = out.split('\n').filter(Boolean);
  const hits = classifyFiles(files);
  if (hits.length === 0) {
    process.stdout.write(
      `Current branch vs ${base}: no security-sensitive files — no review gate.\n`,
    );
    process.exit(0);
  }
  process.stderr.write(
    `Current branch is SECURITY-SENSITIVE (vs ${base}). Touched: ${[...new Set(hits)].join(', ')}\n` +
      `   The pull request needs a review-controller receipt for its exact head before merge.\n`,
  );
  process.exit(1);
}

function main() {
  const argv = process.argv.slice(2);
  const repoIdx = argv.indexOf('--repo');
  const repo = repoIdx !== -1 ? argv[repoIdx + 1] || '' : '';
  const prIdx = argv.indexOf('--pr');
  if (prIdx !== -1) {
    runPrMode(argv[prIdx + 1] || '', repo, parseExpectHead(argv));
    return;
  }
  const diffIdx = argv.indexOf('--diff');
  const base = diffIdx !== -1 ? argv[diffIdx + 1] || 'origin/test' : 'origin/test';
  runDiffMode(base);
}

// Export the surface list + classifier so the unit test can assert the
// classification without spawning the CLI. Guarding main() behind
// require.main === module keeps the CLI behavior identical when run directly.
module.exports = {
  SECURITY_PATHS,
  SEC_REVIEW_LABELS,
  MAX_CLASSIFIABLE_FILES,
  classifyFiles,
  decideReviewGate,
  isPromotePr,
  decidePromoteUpstreamCoverage,
  prRecordHasVerdict,
  fetchPrDiscussion,
  verifyPrOwnerRecord,
  fetchReviewReceipt,
  reviewReceiptObjectPath,
  buildReviewReceiptRequest,
  receiptSigners,
  REVIEW_RECEIPT_MAX_BYTES,
  fetchCommitPulls,
  receiptRunnerFor,
  receiptTokenHold,
  ghReceipt,
  fetchPrCommitShas,
  PR_COMMIT_LIST_CEILING,
  fetchPrFiles,
  hitsForFiles,
  headStillMatches,
  parseExpectHead,
  // exposed for integration tests / CI dry-runs
  buildPromoteCoverage,
};

if (require.main === module) {
  main();
}
