#!/usr/bin/env node

/**
 * Read-only CI failure packet for FDE (ANL-94 item 3).
 *
 * Builds one packet per failed workflow run: every failed job, a redacted
 * tail excerpt of each failed job log, a deterministic likely-cause
 * classification, and a proposed-fix checklist. Output is JSON plus
 * Markdown, written to a local directory (or stdout).
 *
 * Two input modes:
 *   --input <file>   offline: a JSON file { run, jobs: [{ id, name,
 *                    conclusion, html_url, steps, log }] }. No network.
 *   --run <id>       live read-only: HTTP GET only, to
 *                    /repos/<repo>/actions/runs/<id>, its /jobs list, and
 *                    /actions/jobs/<job_id>/logs. Token from GITHUB_TOKEN or
 *                    GH_TOKEN (never printed).
 *
 * Strictly read-only by construction:
 *   - every network call is an HTTP GET; readOnlyGet refuses any other method;
 *   - no child process, no git, no gh CLI, no pull request comment, no
 *     status update, no push, no merge;
 *   - writes only the two packet files, only inside --out-dir.
 *
 * The packet is advice for FDE. Any fix is pushed on the same branch only
 * after Joshua gives a named push OK. Nothing here pushes or merges.
 *
 * Usage:
 *   node scripts/ci-failure-packet/ci-failure-packet.ts --input run.json --out-dir packet/
 *   node scripts/ci-failure-packet/ci-failure-packet.ts --run 123456 --repo RevealUIStudio/revealui --out-dir packet/
 *   node scripts/ci-failure-packet/ci-failure-packet.ts --input run.json --stdout
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACKET_SCHEMA = 'revealui.ci-failure-packet/v1';
export const DEFAULT_REPO = 'RevealUIStudio/revealui';
export const DEFAULT_TAIL_LINES = 60;
export const DEFAULT_MAX_CHARS = 6000;
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const JSON_FILE = 'ci-failure-packet.json';
export const MARKDOWN_FILE = 'ci-failure-packet.md';

type FetchLike = typeof fetch;

interface ReadOptions {
  token?: string;
  fetchImpl?: FetchLike;
  accept?: string;
  method?: string;
}

interface StepLike {
  name: string;
  conclusion: string;
}

interface JobLike {
  id?: number | string | null;
  name?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  steps?: unknown;
  log?: unknown;
  log_error?: unknown;
}

interface RunLike {
  id?: unknown;
  repository?: unknown;
  name?: unknown;
  event?: unknown;
  head_branch?: unknown;
  head_sha?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  attempt?: unknown;
  pull_requests?: Array<{ number?: unknown; base?: unknown }>;
}

interface PacketInput {
  run?: RunLike;
  jobs?: JobLike[];
}

interface ExcerptOptions {
  tailLines?: number;
  maxChars?: number;
}

interface ClassifyInput {
  name: string;
  conclusion: string;
  steps?: StepLike[];
  log: string;
}

interface FetchRunArgs {
  repo: string;
  runId: string;
  token?: string;
  apiBase?: string;
  fetchImpl?: FetchLike;
}

interface MainIo {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

const TICK = String.fromCharCode(96);
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);
const FAILED_STEP_CONCLUSIONS = new Set(['failure', 'timed_out']);

// ---------------------------------------------------------------------------
// Read-only network access
// ---------------------------------------------------------------------------

/**
 * The only network entry point. Refuses anything but GET before sending.
 * @param {string} url
 * @param {{ token?: string, fetchImpl?: typeof fetch, accept?: string, method?: string }} [opts]
 */
export async function readOnlyGet(url: string, opts: ReadOptions = {}) {
  const method = opts.method ?? 'GET';
  if (method !== 'GET') {
    throw new Error(`READ_ONLY_VIOLATION only HTTP GET is allowed, got ${method}`);
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const headers: Record<string, string> = {
    Accept: opts.accept ?? 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'revealui-ci-failure-packet',
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetchImpl(url, { method: 'GET', headers, redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`GITHUB_READ_FAILED GET ${safeUrl(url)} returned HTTP ${res.status}`);
  }
  return res;
}

/** @param {string} url */
function safeUrl(url: string) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return '<unparsable url>';
  }
}

/**
 * @param {string} value
 * @param {string} what
 */
function assertDigits(value: string, what: string) {
  if (!/^[0-9]{1,20}$/.test(value)) throw new Error(`BAD_INPUT ${what} must be digits`);
}

/** @param {string} repo */
function assertRepo(repo: string) {
  if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    throw new Error('BAD_INPUT repo must look like owner/name');
  }
}

/**
 * Fetches a run, its jobs and the logs of failed jobs with GET requests only.
 * @param {{ repo: string, runId: string, token?: string, apiBase?: string, fetchImpl?: typeof fetch }} args
 */
export async function fetchRunInput(args: FetchRunArgs) {
  assertRepo(args.repo);
  assertDigits(args.runId, 'run id');
  const api = (args.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  const base = `${api}/repos/${args.repo}`;
  const get = (path: string) =>
    readOnlyGet(base + path, { token: args.token, fetchImpl: args.fetchImpl });

  const run = (await (await get(`/actions/runs/${args.runId}`)).json()) as Record<string, unknown>;

  const jobs: Array<Record<string, unknown>> = [];
  for (let page = 1; page <= 10; page++) {
    const body = (await (
      await get(`/actions/runs/${args.runId}/jobs?per_page=100&page=${page}`)
    ).json()) as { jobs?: unknown };
    const batch: Array<Record<string, unknown>> = Array.isArray(body?.jobs)
      ? (body.jobs as Array<Record<string, unknown>>)
      : [];
    jobs.push(...batch);
    if (batch.length < 100) break;
  }

  const out: JobLike[] = [];
  for (const job of jobs) {
    const failed = FAILED_CONCLUSIONS.has(String(job?.conclusion ?? ''));
    let log = '';
    let logError = '';
    if (failed && job?.id !== undefined && job?.id !== null) {
      const jobId = String(job.id);
      assertDigits(jobId, 'job id');
      try {
        const res = await readOnlyGet(`${base}/actions/jobs/${jobId}/logs`, {
          token: args.token,
          fetchImpl: args.fetchImpl,
          accept: '*/*',
        });
        const text = await res.text();
        log = text.length > MAX_LOG_BYTES ? text.slice(text.length - MAX_LOG_BYTES) : text;
      } catch (err) {
        logError = err instanceof Error ? err.message : 'log unavailable';
      }
    }
    out.push({
      id: (job?.id ?? null) as number | string | null,
      name: String(job?.name ?? ''),
      conclusion: String(job?.conclusion ?? ''),
      html_url: typeof job?.html_url === 'string' ? job.html_url : '',
      steps: Array.isArray(job?.steps)
        ? job.steps.map((s: { name?: unknown; conclusion?: unknown }) => ({
            name: String(s?.name ?? ''),
            conclusion: String(s?.conclusion ?? ''),
          }))
        : [],
      log,
      log_error: logError,
    });
  }

  const prs = Array.isArray(run?.pull_requests) ? run.pull_requests : [];
  return {
    run: {
      id: run?.id ?? Number(args.runId),
      repository: args.repo,
      name: String(run?.name ?? ''),
      event: String(run?.event ?? ''),
      head_branch: String(run?.head_branch ?? ''),
      head_sha: String(run?.head_sha ?? ''),
      conclusion: String(run?.conclusion ?? ''),
      html_url: typeof run?.html_url === 'string' ? run.html_url : '',
      attempt: run?.run_attempt ?? 1,
      pull_requests: prs
        .map((p: { number?: unknown; base?: { ref?: unknown } }) => ({
          number: p?.number ?? null,
          base: String(p?.base?.ref ?? ''),
        }))
        .filter((p: { number: unknown }) => p.number !== null),
    },
    jobs: out,
  };
}

// ---------------------------------------------------------------------------
// Redaction and excerpting
// ---------------------------------------------------------------------------

const ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are control characters by definition
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

/** @param {string} text */
export function stripAnsi(text: string) {
  return text.replace(ANSI_RE, '');
}

/** @type {Array<[RegExp, string]>} */
const REDACTIONS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    '[REDACTED private-key]',
  ],
  [
    /\b(?:gh[pousr]_[A-Za-z0-9]{16,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g,
    '[REDACTED github-token]',
  ],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,255}\b/g, '[REDACTED api-key]'],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,255}\b/g, '[REDACTED api-key]'],
  [/\bwhsec_[A-Za-z0-9]{8,255}\b/g, '[REDACTED webhook-secret]'],
  [/\b(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,255}\b/g, '[REDACTED chat-token]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED aws-access-key-id]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED google-api-key]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[REDACTED npm-token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED jwt]'],
  [/\b(authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s'"]+/gi, '$1[REDACTED]'],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@'"]+):([^\s/@'"]+)@/gi, '$1$2:[REDACTED]@'],
  [
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?|AUTH)[A-Z0-9_]*)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;'"&]+)/gi,
    '$1$2[REDACTED]',
  ],
  [
    /([?&](?:token|access_token|api_key|apikey|key|sig|signature|password)=)[^&\s'"]+/gi,
    '$1[REDACTED]',
  ],
];

/**
 * Redacts secret-looking values. Deterministic and idempotent.
 * @param {string} text
 */
export function redactSecrets(text: string) {
  let out = text;
  for (const entry of REDACTIONS) out = out.replace(entry[0], entry[1]);
  return out;
}

/**
 * Removes em dashes (U+2014) and control characters other than tab and newline.
 * @param {string} text
 */
export function sanitizeText(text: string) {
  return (
    text
      .replace(/\u2014/g, '-')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters from untrusted logs
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  );
}

/**
 * Cleans one log: ANSI stripped, secrets redacted, em dashes and control
 * characters removed, GitHub log timestamps trimmed.
 * @param {string} log
 */
export function cleanLog(log: string) {
  const noAnsi = stripAnsi(String(log ?? '')).replace(/\r\n?/g, '\n');
  return sanitizeText(redactSecrets(noAnsi))
    .split('\n')
    .map((line) => line.replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /, ''))
    .join('\n');
}

const ERROR_LINE_RE =
  /(##\[error\]|\berror\b|\bfail(?:ed|ure|ing)?\b|\bTS\d{4,5}\b|AssertionError|ERR_PNPM_[A-Z_]+|ELIFECYCLE|✖|✗|×)/i;

/**
 * Tail excerpt of a cleaned log, bounded by lines and characters, plus the
 * first error-looking lines as anchors.
 * @param {string} cleaned
 * @param {{ tailLines?: number, maxChars?: number }} [opts]
 */
export function excerptLog(cleaned: string, opts: ExcerptOptions = {}) {
  const tailLines = Math.max(1, opts.tailLines ?? DEFAULT_TAIL_LINES);
  const maxChars = Math.max(200, opts.maxChars ?? DEFAULT_MAX_CHARS);
  const lines = cleaned.split('\n');
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
  const total = lines.length;
  let tail = lines.slice(Math.max(0, total - tailLines));
  let truncated = tail.length < total;
  let text = tail.join('\n');
  if (text.length > maxChars) {
    text = text.slice(text.length - maxChars);
    const nl = text.indexOf('\n');
    if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
    tail = text.split('\n');
    truncated = true;
  }
  /** @type {Array<{ line: number, text: string }>} */
  const anchors = [];
  for (let i = 0; i < total && anchors.length < 8; i++) {
    const l = lines[i] ?? '';
    if (ERROR_LINE_RE.test(l) && l.trim().length > 0) {
      anchors.push({ line: i + 1, text: l.trim().slice(0, 300) });
    }
  }
  return {
    total_lines: total,
    excerpt_lines: tail.length,
    truncated,
    tail: tail.join('\n'),
    error_anchors: anchors,
  };
}

// ---------------------------------------------------------------------------
// Deterministic likely-cause classification
// ---------------------------------------------------------------------------

/**
 * Ordered rules. The first rule whose pattern matches the failed job name,
 * a failed step name, or the cleaned log is the primary cause.
 * @type {Array<{ id: string, label: string, patterns: RegExp[], fixes: string[] }>}
 */
export const CAUSE_RULES = [
  {
    id: 'lockfile',
    label: 'Dependency install or lockfile mismatch',
    patterns: [
      /ERR_PNPM_OUTDATED_LOCKFILE/,
      /ERR_PNPM_LOCKFILE_CONFIG_MISMATCH/,
      /ERR_PNPM_FROZEN_LOCKFILE/,
      /frozen[- ]lockfile/i,
      /ERR_PNPM_(?:BAD_PM_VERSION|UNSUPPORTED_ENGINE|PEER_DEP_ISSUES|MINIMUM_RELEASE_AGE_VIOLATION)/,
      /specifiers in the lockfile don't match/i,
    ],
    fixes: [
      'Check whether package.json or pnpm-workspace.yaml changed without a matching pnpm-lock.yaml update.',
      'Regenerate the lockfile with the pinned pnpm version (never below pnpm 12.30.1, never a major downgrade) and review the diff.',
      'Confirm Node is >=26.15.1 and the package manager version matches the manifest pins.',
    ],
  },
  {
    id: 'signature',
    label: 'Commit signature or identity check',
    patterns: [
      /commit[- ]signature/i,
      /unsigned commit/i,
      /signature (?:is )?(?:not verified|invalid|missing)/i,
      /unknown_key/,
    ],
    fixes: [
      'List the unsigned or unverifiable commits on the PR head.',
      'Re-create the change as a signed commit with the owner signing key in WSL; do not rewrite history without a named OK.',
    ],
  },
  {
    id: 'migration',
    label: 'Database migration failure',
    patterns: [
      /drizzle-kit/i,
      /\bmigrations?\b[^\n]*\b(?:fail(?:ed|ure)?|error)\b/i,
      /\b(?:fail(?:ed|ure)?|error)\b[^\n]*\bmigrations?\b/i,
      /relation "[^"]+" already exists/,
      /assert-migration-count/i,
      /migration count/i,
    ],
    fixes: [
      'Read the first migration error line and identify the migration file.',
      'Check migration order, the journal, and the expected migration count.',
      'Never edit an already-applied migration; add a new forward migration instead.',
    ],
  },
  {
    id: 'typecheck',
    label: 'TypeScript type error',
    patterns: [
      /\berror TS\d{4,5}\b/,
      /\btsc\b[^\n]*(?:failed|error)/i,
      /typecheck[^\n]*(?:failed|error)/i,
    ],
    fixes: [
      'Open each file:line in the TS error list and fix the type at the source.',
      'Do not silence errors with ts-ignore, ts-expect-error without a reason, or any.',
      'Re-run the package typecheck locally on Node >=26.15.1 before proposing a push.',
    ],
  },
  {
    id: 'lint',
    label: 'Lint, format, or repository guard failure',
    patterns: [
      /\bbiome\b/i,
      /\blint(?:er|ing)?\b[^\n]*\b(?:fail(?:ed)?|errors?|found)\b/i,
      /Found \d+ (?:errors?|warnings?)\./,
      /\b(?:em ?dash|copy[- ]guard|client[- ]leak|leak[- ]scan|gitleaks|action pin|secrets? scan)\b[^\n]*\b(?:fail(?:ed)?|found|blocked)\b/i,
    ],
    fixes: [
      'Read the rule name and file:line for each diagnostic.',
      'Apply the formatter or lint fix locally (for example biome check on the touched files) and re-check.',
      'For guard failures (copy, leak, secret, action pin), remove the flagged content rather than widening an allowlist.',
    ],
  },
  {
    id: 'playwright',
    label: 'Playwright end-to-end, accessibility, or visual test failure',
    patterns: [
      /\bplaywright\b/i,
      /\[\s*(?:chromium|firefox|webkit)\s*\]\s*\u203A/,
      /\btoHaveScreenshot\b/,
      /Screenshot comparison failed/i,
      /\baxe\b[^\n]*violation/i,
      /browserType\.launch/,
      /Executable doesn't exist at[^\n]*ms-playwright/,
    ],
    fixes: [
      'Open the Playwright report, trace, and failure video or screenshot artifacts for the failed spec.',
      'Decide whether the failure is a real regression, a stale visual baseline, or an environment or timing issue.',
      'Update snapshots only when the UI change is intended and reviewed; re-run the failing spec locally.',
    ],
  },
  {
    id: 'vitest',
    label: 'Unit or integration test failure (Vitest)',
    patterns: [
      /\bvitest\b/i,
      /\bFAIL\b\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?/,
      /AssertionError/,
      /Test Files\s+\d+ failed/,
      /Tests\s+\d+ failed/,
    ],
    fixes: [
      'List the failed test files and test names from the log.',
      'Re-run only the failing files locally on Node >=26.15.1 to reproduce.',
      'Fix the code or the test expectation; do not skip, quarantine, or loosen assertions to get green.',
    ],
  },
  {
    id: 'build',
    label: 'Build failure',
    patterns: [
      /Failed to compile/i,
      /\bnext build\b/i,
      /\bturbo\b[^\n]*\bbuild\b[^\n]*(?:fail|error)/i,
      /Build error occurred/i,
      /Module not found/i,
      /Cannot find module/i,
      /ERR_MODULE_NOT_FOUND/,
    ],
    fixes: [
      'Find the first build error (missing module, compile error, or bundling failure).',
      'Reproduce with the same build command locally on Node >=26.15.1.',
      'Fix the import, config, or source error; do not disable the build step.',
    ],
  },
  {
    id: 'timeout',
    label: 'Job timed out or was cancelled by a time limit',
    patterns: [
      /exceeded the maximum execution time/i,
      /The operation was canceled/i,
      /\btimed out\b/i,
    ],
    fixes: [
      'Check whether the job hung (open handles, a server that never exits) or is genuinely slow.',
      'A single timeout with no related code change may be infrastructure; re-running is a human decision.',
    ],
  },
  {
    id: 'infrastructure',
    label: 'Runner, network, or external service problem',
    patterns: [
      /The runner has received a shutdown signal/i,
      /lost communication with the server/i,
      /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/,
      /No space left on device/i,
      /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Time)/,
      /rate limit exceeded/i,
    ],
    fixes: [
      'Confirm the failure is not caused by the PR diff.',
      'Re-running the failed job is a human decision; record the evidence in the packet.',
    ],
  },
];

/** @type {Array<[RegExp, string]>} */
const JOB_NAME_HINTS: Array<[RegExp, string]> = [
  [/typecheck|type check/i, 'typecheck'],
  [/migration|drizzle/i, 'migration'],
  [/e2e|playwright|accessibility|visual/i, 'playwright'],
  [/unit|integration|test/i, 'vitest'],
  [/build/i, 'build'],
  [/quality|lint/i, 'lint'],
  [/signature/i, 'signature'],
];

/**
 * @param {{ name: string, conclusion: string, steps?: Array<{ name: string, conclusion: string }>, log: string }} job
 */
export function classifyJob(job: ClassifyInput) {
  const cleaned = cleanLog(job.log ?? '');
  const stepNames = (job.steps ?? [])
    .filter((s) => FAILED_STEP_CONCLUSIONS.has(s.conclusion))
    .map((s) => s.name)
    .join('\n');
  const haystack = `${job.name}\n${stepNames}\n${cleaned}`;
  /** @type {Array<{ id: string, label: string, matched: string }>} */
  const matches = [];
  for (const rule of CAUSE_RULES) {
    for (const p of rule.patterns) {
      const m = haystack.match(p);
      if (m) {
        matches.push({
          id: rule.id,
          label: rule.label,
          matched: sanitizeText(redactSecrets(m[0])).slice(0, 120),
        });
        break;
      }
    }
  }
  if (job.conclusion === 'timed_out' && !matches.some((m) => m.id === 'timeout')) {
    const rule = CAUSE_RULES.find((r) => r.id === 'timeout');
    if (rule) matches.push({ id: rule.id, label: rule.label, matched: 'job conclusion timed_out' });
  }
  if (matches.length === 0) {
    for (const hint of JOB_NAME_HINTS) {
      const re = hint[0];
      const id = hint[1];
      if (re.test(job.name)) {
        const rule = CAUSE_RULES.find((r) => r.id === id);
        if (rule) {
          matches.push({
            id: rule.id,
            label: rule.label,
            matched: `job name hint: ${job.name.slice(0, 80)}`,
          });
        }
        break;
      }
    }
  }
  const primary = matches[0] ?? { id: 'unknown', label: 'Unclassified failure', matched: '' };
  const rule = CAUSE_RULES.find((r) => r.id === primary.id);
  const fixes = rule
    ? [...rule.fixes]
    : [
        'Read the log excerpt and error anchors to find the first failing command.',
        'Reproduce that command locally on Node >=26.15.1 and pnpm >=12.30.1.',
      ];
  return {
    primary_cause: primary.id,
    primary_cause_label: primary.label,
    evidence: primary.matched,
    other_matches: matches.slice(1).map((m) => m.id),
    proposed_fix_checklist: fixes,
    cleaned_log: cleaned,
  };
}

// ---------------------------------------------------------------------------
// Packet assembly
// ---------------------------------------------------------------------------

export const GUARDRAILS = [
  'Read-only packet: this tool never pushes, comments, approves, re-runs, or merges.',
  'Any fix lands on the same PR branch only after Joshua gives a named push OK for that bundle.',
  'No merge action. Joshua hand-merges with a merge commit in the GitHub web UI.',
  'Never downgrade Node below 26.15.1 or pnpm below 12.30.1, and never downgrade a major version.',
  'Log excerpts are redacted and truncated; open the job URL for the full log.',
];

/** @param {unknown} v */
function str(v: unknown) {
  return sanitizeText(redactSecrets(String(v ?? '')));
}

/**
 * @param {{ run?: any, jobs?: any[] }} input
 * @param {{ tailLines?: number, maxChars?: number }} [opts]
 */
export function buildPacket(input: PacketInput, opts: ExcerptOptions = {}) {
  const run = input?.run ?? {};
  const jobs = Array.isArray(input?.jobs) ? input.jobs : [];
  const failed = jobs.filter((j: JobLike) => FAILED_CONCLUSIONS.has(String(j?.conclusion ?? '')));
  const packetJobs = failed.map((j: JobLike) => {
    const c = classifyJob({
      name: String(j?.name ?? ''),
      conclusion: String(j?.conclusion ?? ''),
      steps: Array.isArray(j?.steps) ? (j.steps as StepLike[]) : [],
      log: String(j?.log ?? ''),
    });
    const excerpt = excerptLog(c.cleaned_log, opts);
    return {
      id: j?.id ?? null,
      name: str(j?.name),
      conclusion: str(j?.conclusion),
      url: str(j?.html_url),
      failed_steps: (Array.isArray(j?.steps) ? j.steps : [])
        .filter((s: { name?: unknown; conclusion?: unknown }) =>
          FAILED_STEP_CONCLUSIONS.has(String(s?.conclusion ?? '')),
        )
        .map((s: { name?: unknown }) => str(s?.name)),
      log_available: String(j?.log ?? '').length > 0,
      log_error: str(j?.log_error),
      likely_cause: c.primary_cause,
      likely_cause_label: c.primary_cause_label,
      cause_evidence: c.evidence,
      other_matches: c.other_matches,
      log_excerpt: excerpt,
      proposed_fix_checklist: c.proposed_fix_checklist,
    };
  });
  const prs = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  return {
    schema: PACKET_SCHEMA,
    read_only: true,
    run: {
      id: run.id ?? null,
      repository: str(run.repository),
      workflow: str(run.name),
      event: str(run.event),
      head_branch: str(run.head_branch),
      head_sha: str(run.head_sha),
      conclusion: str(run.conclusion),
      url: str(run.html_url),
      attempt: run.attempt ?? 1,
      pull_requests: prs.map((p) => ({
        number: p?.number ?? null,
        base: str(p?.base),
      })),
    },
    summary: {
      jobs_total: jobs.length,
      jobs_failed: packetJobs.length,
      failed_job_names: packetJobs.map((j) => j.name),
      likely_causes: [...new Set(packetJobs.map((j) => j.likely_cause))],
    },
    failed_jobs: packetJobs,
    guardrails: GUARDRAILS,
  };
}

/** @param {string} text */
function fence(text: string) {
  let n = 3;
  let run = 0;
  for (const ch of text) {
    if (ch === TICK) {
      run++;
      if (run + 1 > n) n = run + 1;
    } else {
      run = 0;
    }
  }
  return TICK.repeat(n);
}

/** @param {string} text */
function code(text: string) {
  return TICK + text.split(TICK).join("'") + TICK;
}

/**
 * @param {ReturnType<typeof buildPacket>} packet
 */
export function renderMarkdown(packet: ReturnType<typeof buildPacket>) {
  const r = packet.run;
  /** @type {string[]} */
  const out = [];
  out.push('# CI failure packet (read-only)');
  out.push('');
  out.push(`- Repository: ${r.repository || 'unknown'}`);
  out.push(
    '- Workflow: ' +
      (r.workflow || 'unknown') +
      ' (run ' +
      (r.id ?? 'unknown') +
      ', attempt ' +
      r.attempt +
      ')',
  );
  if (r.url) out.push(`- Run URL: ${r.url}`);
  out.push(`- Event: ${r.event || 'unknown'}; head branch: ${r.head_branch || 'unknown'}`);
  out.push(`- Head SHA: ${r.head_sha || 'unknown'}`);
  if (r.pull_requests.length > 0) {
    out.push(
      '- Pull requests: ' +
        r.pull_requests.map((p) => `#${p.number}${p.base ? ` (base ${p.base})` : ''}`).join(', '),
    );
  }
  out.push(`- Run conclusion: ${r.conclusion || 'unknown'}`);
  out.push(`- Failed jobs: ${packet.summary.jobs_failed} of ${packet.summary.jobs_total}`);
  out.push('');
  if (packet.failed_jobs.length === 0) {
    out.push('No failed jobs found in this run.');
    out.push('');
  }
  for (const j of packet.failed_jobs) {
    out.push(`## ${j.name || 'unnamed job'} (${j.conclusion})`);
    out.push('');
    if (j.url) out.push(`- Job URL: ${j.url}`);
    if (j.failed_steps.length > 0) out.push(`- Failed steps: ${j.failed_steps.join('; ')}`);
    out.push(`- Likely cause: ${j.likely_cause_label} (${code(j.likely_cause)})`);
    if (j.cause_evidence) out.push(`- Evidence: ${code(j.cause_evidence)}`);
    if (j.other_matches.length > 0) out.push(`- Other matches: ${j.other_matches.join(', ')}`);
    if (!j.log_available) out.push(`- Log: not available${j.log_error ? ` (${j.log_error})` : ''}`);
    out.push('');
    out.push('### Proposed fix checklist');
    out.push('');
    for (const f of j.proposed_fix_checklist) out.push(`- [ ] ${f}`);
    out.push(
      '- [ ] Prepare the fix on the same branch as a bundle; push only after a named push OK.',
    );
    out.push('');
    if (j.log_excerpt.error_anchors.length > 0) {
      out.push('### First error lines');
      out.push('');
      for (const a of j.log_excerpt.error_anchors) out.push(`- L${a.line}: ${code(a.text)}`);
      out.push('');
    }
    if (j.log_available) {
      const f = fence(j.log_excerpt.tail);
      out.push(
        '### Log excerpt (last ' +
          j.log_excerpt.excerpt_lines +
          ' of ' +
          j.log_excerpt.total_lines +
          ' lines' +
          (j.log_excerpt.truncated ? ', truncated' : '') +
          ', redacted)',
      );
      out.push('');
      out.push(`${f}text`);
      out.push(j.log_excerpt.tail);
      out.push(f);
      out.push('');
    }
  }
  out.push('## Guardrails');
  out.push('');
  for (const g of packet.guardrails) out.push(`- ${g}`);
  out.push('');
  return sanitizeText(out.join('\n'));
}

/** @param {ReturnType<typeof buildPacket>} packet */
export function renderJson(packet: ReturnType<typeof buildPacket>) {
  return `${sanitizeText(JSON.stringify(packet, null, 2))}\n`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** @param {string[]} argv */
export function parseArgs(argv: string[]) {
  const a = {
    input: undefined as string | undefined,
    run: undefined as string | undefined,
    repo: DEFAULT_REPO,
    outDir: undefined as string | undefined,
    stdout: false,
    tailLines: DEFAULT_TAIL_LINES,
    maxChars: DEFAULT_MAX_CHARS,
    help: false,
  };
  // Index loop: an option consumes the following value by advancing i.
  // biome-ignore lint/style/useForOf: the loop advances i past option values
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`BAD_ARG ${k} needs a value`);
      return v;
    };
    if (k === '--input') a.input = next();
    else if (k === '--run') a.run = next();
    else if (k === '--repo') a.repo = next();
    else if (k === '--out-dir') a.outDir = next();
    else if (k === '--stdout') a.stdout = true;
    else if (k === '--tail-lines') a.tailLines = Number.parseInt(next(), 10);
    else if (k === '--max-chars') a.maxChars = Number.parseInt(next(), 10);
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`BAD_ARG unknown argument ${k}`);
  }
  if (!Number.isInteger(a.tailLines) || a.tailLines < 1) {
    throw new Error('BAD_ARG --tail-lines must be a positive integer');
  }
  if (!Number.isInteger(a.maxChars) || a.maxChars < 200) {
    throw new Error('BAD_ARG --max-chars must be an integer >= 200');
  }
  return a;
}

const USAGE = [
  'Read-only CI failure packet for FDE.',
  '  --input <file>      offline JSON { run, jobs } (no network)',
  '  --run <id>          read a workflow run with GET requests only',
  `  --repo <owner/name> default ${DEFAULT_REPO}`,
  `  --out-dir <dir>     write ${JSON_FILE} and ${MARKDOWN_FILE}`,
  '  --stdout            print the Markdown packet',
  `  --tail-lines <n>    excerpt tail length (default ${DEFAULT_TAIL_LINES})`,
  `  --max-chars <n>     excerpt character cap (default ${DEFAULT_MAX_CHARS})`,
].join('\n');

/**
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch, stdout?: (s: string) => void, stderr?: (s: string) => void }} [io]
 */
export async function main(argv: string[], io: MainIo = {}) {
  const env = io.env ?? process.env;
  const out = io.stdout ?? ((s) => process.stdout.write(s));
  const err = io.stderr ?? ((s) => process.stderr.write(s));
  try {
    const a = parseArgs(argv);
    if (a.help) {
      out(`${USAGE}\n`);
      return 0;
    }
    if ((a.input ? 1 : 0) + (a.run ? 1 : 0) !== 1) {
      throw new Error('BAD_ARG pass exactly one of --input or --run');
    }
    if (!(a.outDir || a.stdout)) throw new Error('BAD_ARG pass --out-dir or --stdout');
    let input: PacketInput;
    if (a.input) {
      input = JSON.parse(readFileSync(a.input, 'utf8'));
    } else {
      input = await fetchRunInput({
        repo: a.repo,
        runId: String(a.run),
        token: env.GITHUB_TOKEN || env.GH_TOKEN || undefined,
        apiBase: env.GITHUB_API_URL || undefined,
        fetchImpl: io.fetchImpl,
      });
    }
    const packet = buildPacket(input, { tailLines: a.tailLines, maxChars: a.maxChars });
    const md = renderMarkdown(packet);
    const json = renderJson(packet);
    if (a.outDir) {
      const dir = resolve(a.outDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, JSON_FILE), json);
      writeFileSync(join(dir, MARKDOWN_FILE), md);
      err(`PACKET_WRITTEN ${join(dir, JSON_FILE)} ${join(dir, MARKDOWN_FILE)}\n`);
    }
    if (a.stdout) out(md);
    err(
      'PACKET_SUMMARY failed_jobs=' +
        packet.summary.jobs_failed +
        ' causes=' +
        (packet.summary.likely_causes.join(',') || 'none') +
        '\n',
    );
    return 0;
  } catch (e) {
    err(`PACKET_ERROR ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
