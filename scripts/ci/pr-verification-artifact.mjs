/**
 * Per-PR verification artifact packer (ANL-94 item 2).
 *
 * Builds one structured, downloadable verification artifact for a pull
 * request from files CI already produced:
 *   - the success demo capture (screenshots, videos, traces) written by
 *     e2e/pr-verification-demo.capture.ts,
 *   - the existing E2E suite outputs in the combined e2e-results artifact
 *     (Playwright JSON reports, failure screenshots, failure videos, traces,
 *     visual snapshot actual/diff images),
 *   - the exact verification commands and their results, read from the job
 *     logs of this workflow run.
 *
 * Read-only and advisory. It never calls the GitHub API, never comments,
 * approves, labels or merges, and never changes a check result. Every text
 * file it writes is redacted (secret-like values replaced) and has em dashes
 * replaced, and a final scan fails the pack if anything slipped through.
 *
 * Zero dependencies, so the CI job can run it straight after checkout.
 *
 * Usage:
 *   node scripts/ci/pr-verification-artifact.mjs pack \
 *     --out pr-verification-artifact \
 *     [--changed-files changed-files.txt] \
 *     [--demo-dir pr-verification-media] \
 *     [--e2e-dir e2e-combined] \
 *     [--jobs jobs.json] [--logs-dir job-logs] \
 *     [--demo-outcome success|failure|skipped|not-run]
 *
 *   node scripts/ci/pr-verification-artifact.mjs classify --changed-files f.txt
 *     prints ui_behavior=true|false
 *
 *   node scripts/ci/pr-verification-artifact.mjs commands > commands.json
 *     prints the command table used to read job logs
 *
 * Pull request metadata comes from the environment: PR_NUMBER, HEAD_SHA,
 * BASE_REF, HEAD_REF, RUN_URL, RUN_ATTEMPT, DEMO_OUTCOME.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA = 'revealui.pr-verification-artifact.v1';
export const EM_DASH = String.fromCharCode(0x2014);
export const REDACTED = '[REDACTED]';
const TICK = String.fromCharCode(96);

/** Media copied into the artifact is capped so one run cannot upload GBs. */
export const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_MEDIA_TOTAL_BYTES = 200 * 1024 * 1024;
/** Lines kept per command output excerpt. */
export const EXCERPT_LINES = 60;
export const MAX_EXCERPT_LINE_CHARS = 400;

/**
 * Exact commands CI runs for each verification job, keyed by the job's
 * display name in .github/workflows/ci.yml. Kept in lockstep with ci.yml by
 * the unit tests.
 */
export const VERIFICATION_COMMANDS = [
  { id: 'quality-lint', job: 'Quality', command: 'pnpm lint' },
  { id: 'quality-any', job: 'Quality', command: 'pnpm audit:any' },
  { id: 'quality-console', job: 'Quality', command: 'pnpm audit:console' },
  { id: 'typecheck-affected', job: 'Typecheck', command: 'pnpm turbo typecheck --affected' },
  { id: 'typecheck-all', job: 'Typecheck', command: 'pnpm typecheck:all' },
  { id: 'unit', job: 'Unit Tests (suite)', command: 'pnpm test' },
  {
    id: 'e2e-smoke',
    job: 'E2E Smoke (suite)',
    command: 'pnpm exec playwright test --project=chromium e2e/smoke.e2e.ts',
  },
  {
    id: 'e2e-accessibility',
    job: 'Accessibility (E2E) (suite)',
    command: 'pnpm exec playwright test --project=chromium e2e/accessibility.e2e.ts',
  },
  {
    id: 'e2e-visual',
    job: 'Visual Regression (E2E) (suite)',
    command: 'pnpm exec playwright test --project=chromium e2e/visual-snapshots.e2e.ts',
  },
  {
    id: 'pr-verification-demo',
    job: 'E2E Smoke (suite)',
    command: 'pnpm exec playwright test --config=playwright.pr-verification.config.ts',
  },
];

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

const UI_PREFIXES = [
  'apps/admin/',
  'apps/marketing/',
  'apps/docs/',
  'packages/presentation/',
  'packages/editor/',
  'packages/tokens/',
  'e2e/',
];

const BEHAVIOR_PREFIXES = ['apps/server/', 'apps/', 'packages/'];

const CODE_SUFFIXES = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.json'];

function isDocLike(file) {
  return file.endsWith('.md') || file.endsWith('.mdx') || file.startsWith('docs/');
}

function hasCodeSuffix(file) {
  return CODE_SUFFIXES.some((suffix) => file.endsWith(suffix));
}

/**
 * Classify a pull request from its changed files.
 *
 * kind is one of:
 *   ui        a UI surface changed (admin, marketing, docs app, presentation,
 *             editor, tokens, e2e, or any .tsx/.css file)
 *   behavior  runtime code changed outside UI surfaces (server, packages)
 *   other     nothing UI or behavior (docs, markdown, CI, config only)
 *
 * @param {string[]} files
 */
export function classifyChangedFiles(files) {
  const uiFiles = [];
  const behaviorFiles = [];
  for (const raw of files) {
    const file = raw.trim();
    if (file.length === 0 || isDocLike(file)) continue;
    const ui =
      UI_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
      file.endsWith('.tsx') ||
      file.endsWith('.css') ||
      file.endsWith('.scss');
    if (ui) {
      uiFiles.push(file);
      continue;
    }
    if (BEHAVIOR_PREFIXES.some((prefix) => file.startsWith(prefix)) && hasCodeSuffix(file)) {
      behaviorFiles.push(file);
    }
  }
  const kind = uiFiles.length > 0 ? 'ui' : behaviorFiles.length > 0 ? 'behavior' : 'other';
  return { kind, uiBehavior: kind !== 'other', uiFiles, behaviorFiles };
}

// ---------------------------------------------------------------------------
// Redaction and dash scrubbing
// ---------------------------------------------------------------------------

const SECRET_PATTERNS = [
  // PEM private keys (any label).
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // GitHub tokens and fine-grained PATs.
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  // Stripe style secret and restricted keys, live or test.
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
  // Stripe webhook secrets.
  /\bwhsec_[A-Za-z0-9]{8,}\b/g,
  // npm tokens.
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  // Slack tokens.
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // Authorization schemes followed by a credential.
  /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
];

const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;

const KEY_VALUE_SECRET =
  /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|KEK|CREDENTIALS?)[A-Z0-9_]*)(\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi;

/**
 * Replace secret-like values with [REDACTED]. Returns the cleaned text and
 * the number of replacements.
 *
 * @param {string} input
 * @returns {{ text: string, count: number }}
 */
export function redactSecrets(input) {
  let text = String(input);
  let count = 0;
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (match, scheme) => {
      count += 1;
      if (typeof scheme === 'string' && /^(Bearer|Basic|token)$/i.test(scheme)) {
        return scheme + ' ' + REDACTED;
      }
      return REDACTED;
    });
  }
  text = text.replace(URL_CREDENTIALS, (m, scheme, user, pass_) => {
    if (pass_ === REDACTED) return m;
    count += 1;
    return scheme + user + ':' + REDACTED + '@';
  });
  text = text.replace(KEY_VALUE_SECRET, (match, key, sep, value) => {
    if (value.includes(REDACTED)) return match;
    // Keep obvious non-secrets: booleans, numbers and empty strings.
    const bare = value.replace(/^["']|["']$/g, '');
    if (bare.length === 0 || /^(?:true|false|null|\d+)$/i.test(bare)) return match;
    count += 1;
    return key + sep + REDACTED;
  });
  return { text, count };
}

/**
 * Replace every em dash with " - ".
 *
 * @param {string} input
 * @returns {string}
 */
export function stripEmDash(input) {
  return String(input).split(EM_DASH).join(' - ');
}

// ---------------------------------------------------------------------------
// Media collection
// ---------------------------------------------------------------------------

const MEDIA_KINDS = new Map([
  ['.png', 'screenshot'],
  ['.jpg', 'screenshot'],
  ['.jpeg', 'screenshot'],
  ['.webp', 'screenshot'],
  ['.webm', 'video'],
  ['.mp4', 'video'],
  ['.zip', 'trace'],
]);

/**
 * Walk a directory and list media files, sorted for determinism. Symbolic
 * links are skipped so an artifact can never pull in files from elsewhere.
 *
 * @param {string} root
 */
export function listMedia(root) {
  const out = [];
  if (!root || !existsSync(root)) return out;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      // Playwright attachment copies duplicate the explicit screenshots.
      if (path.basename(dir) === 'attachments') continue;
      const kind = MEDIA_KINDS.get(path.extname(entry.name).toLowerCase());
      if (!kind) continue;
      out.push({
        source: full,
        rel: path.relative(root, full).split(path.sep).join('/'),
        kind,
        bytes: statSync(full).size,
      });
    }
  };
  walk(root);
  return out;
}

/**
 * Find files under root whose name passes predicate.
 *
 * @param {string} root
 * @param {(name: string, rel: string) => boolean} predicate
 * @returns {string[]} relative paths
 */
export function findFiles(root, predicate) {
  const out = [];
  if (!root || !existsSync(root)) return out;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && predicate(entry.name, rel)) out.push(rel);
    }
  };
  walk(root);
  return out;
}

/**
 * Summarize a Playwright JSON report.
 *
 * @param {string} file
 */
export function summarizePlaywrightJson(file) {
  try {
    const json = JSON.parse(readFileSync(file, 'utf8'));
    const stats = json && typeof json === 'object' ? json.stats : null;
    if (!stats || typeof stats !== 'object') return null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return {
      file,
      expected: num(stats.expected),
      unexpected: num(stats.unexpected),
      flaky: num(stats.flaky),
      skipped: num(stats.skipped),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Job logs
// ---------------------------------------------------------------------------

/**
 * Strip the GitHub Actions timestamp prefix from a log line.
 *
 * @param {string} line
 * @returns {string}
 */
export function stripLogTimestamp(line) {
  return line.replace(/^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z ?/, '');
}

/**
 * Strip ANSI escape sequences.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping needs ESC
  return text.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * Extract the output of one command from a job log. GitHub logs echo the
 * step script after a line "##[group]Run <command>". The excerpt starts
 * after the echoed script and ends at the next step group, the step end
 * marker, or EXCERPT_LINES lines, whichever comes first.
 *
 * @param {string} log
 * @param {string} command
 * @returns {{ found: boolean, excerpt: string, truncated: boolean }}
 */
export function extractCommandOutput(log, command) {
  const lines = stripAnsi(String(log)).split(/\r?\n/).map(stripLogTimestamp);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '##[group]Run ' + command || line === command || line === '$ ' + command) {
      start = i;
      break;
    }
  }
  if (start === -1) return { found: false, excerpt: '', truncated: false };
  // Skip the echoed script lines of a multi-line run block.
  // Skip the echoed script and the runner's "shell:"/"env:" header lines.
  let i = start + 1;
  if (lines[start].trim().startsWith('##[group]')) {
    while (i < lines.length && lines[i].trim() !== '##[endgroup]') i++;
    if (i < lines.length) i++;
  }
  const body = [];
  let truncated = false;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (t === '##[endgroup]') continue;
    if (t.startsWith('##[group]')) break;
    if (t.startsWith('Post job cleanup.')) break;
    if (t.startsWith('##[error]Process completed')) {
      body.push(t);
      break;
    }
    body.push(
      line.length > MAX_EXCERPT_LINE_CHARS ? line.slice(0, MAX_EXCERPT_LINE_CHARS) + ' ...' : line,
    );
    if (body.length >= EXCERPT_LINES) {
      truncated = i < lines.length - 1;
      break;
    }
  }
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  return { found: true, excerpt: body.join('\n'), truncated };
}

// ---------------------------------------------------------------------------
// Pack
// ---------------------------------------------------------------------------

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '-');
}

function readLines(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export function mdCell(value) {
  // Escape backslashes before pipes so a trailing backslash cannot undo the pipe escape
  // (CodeQL js/incomplete-sanitization).
  return stripEmDash(String(value))
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function code(value) {
  return TICK + mdCell(value) + TICK;
}

/**
 * Build the artifact directory.
 *
 * @param {Object} opts
 * @param {string} opts.out
 * @param {string} [opts.changedFiles]
 * @param {string} [opts.demoDir]
 * @param {string} [opts.e2eDir]
 * @param {string} [opts.jobs]
 * @param {string} [opts.logsDir]
 * @param {Record<string, string | undefined>} [opts.env]
 */
export function packArtifact(opts) {
  const env = opts.env ?? {};
  const out = opts.out;
  const problems = [];
  let redactions = 0;

  const clean = (text) => {
    const r = redactSecrets(text);
    redactions += r.count;
    return stripEmDash(r.text);
  };

  mkdirSync(out, { recursive: true });

  const changed = readLines(opts.changedFiles);
  const classification = classifyChangedFiles(changed);

  // --- jobs -------------------------------------------------------------
  let jobs = [];
  if (opts.jobs && existsSync(opts.jobs)) {
    try {
      const parsed = JSON.parse(readFileSync(opts.jobs, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.jobs) ? parsed.jobs : [];
      jobs = list.map((j) => ({
        id: Number(j.id) || 0,
        name: String(j.name ?? ''),
        conclusion: String(j.conclusion ?? ''),
        status: String(j.status ?? ''),
      }));
    } catch {
      problems.push('jobs file could not be parsed');
    }
  }

  const jobByName = new Map();
  for (const job of jobs) jobByName.set(job.name, job);

  const readLog = (job) => {
    if (!opts.logsDir || !job) return null;
    const candidates = [
      path.join(opts.logsDir, job.id + '.log'),
      path.join(opts.logsDir, safeSegment(job.name) + '.log'),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return readFileSync(c, 'utf8');
    }
    return null;
  };

  const commandsDir = path.join(out, 'commands');
  mkdirSync(commandsDir, { recursive: true });
  const commands = VERIFICATION_COMMANDS.map((entry) => {
    const job = jobByName.get(entry.job);
    const jobResult = job ? job.conclusion || job.status || 'unknown' : 'not-run';
    const log = readLog(job);
    const extracted =
      log === null
        ? { found: false, excerpt: '', truncated: false }
        : extractCommandOutput(log, entry.command);
    let outputFile = null;
    if (extracted.found) {
      outputFile = 'commands/' + entry.id + '.txt';
      const header =
        '$ ' + entry.command + '\n# job: ' + entry.job + '\n# job result: ' + jobResult + '\n\n';
      writeFileSync(path.join(out, outputFile), clean(header + extracted.excerpt + '\n'));
    }
    return {
      id: entry.id,
      job: entry.job,
      command: entry.command,
      jobResult,
      outputCaptured: extracted.found,
      outputTruncated: extracted.truncated,
      outputFile,
    };
  });

  // --- media ------------------------------------------------------------
  const media = [];
  let mediaBytes = 0;
  const copyMedia = (files, destPrefix, source) => {
    for (const file of files) {
      const record = {
        path: null,
        sourcePath: file.rel,
        source,
        kind: file.kind,
        bytes: file.bytes,
        sha256: null,
        included: false,
        note: null,
      };
      if (file.bytes > MAX_MEDIA_FILE_BYTES) {
        record.note = 'skipped: larger than the per-file limit';
      } else if (mediaBytes + file.bytes > MAX_MEDIA_TOTAL_BYTES) {
        record.note = 'skipped: artifact media size limit reached';
      } else {
        const dest = path.posix.join('media', destPrefix, file.rel);
        const destFull = path.join(out, dest);
        mkdirSync(path.dirname(destFull), { recursive: true });
        copyFileSync(file.source, destFull);
        mediaBytes += file.bytes;
        record.path = dest;
        record.sha256 = sha256File(destFull);
        record.included = true;
      }
      media.push(record);
    }
  };

  copyMedia(listMedia(opts.demoDir), 'success-demo', 'success-demo');
  copyMedia(listMedia(opts.e2eDir), 'e2e-suites', 'e2e-suites');

  let captures = null;
  if (opts.demoDir && existsSync(path.join(opts.demoDir, 'captures.json'))) {
    try {
      captures = JSON.parse(readFileSync(path.join(opts.demoDir, 'captures.json'), 'utf8'));
      writeFileSync(path.join(out, 'captures.json'), clean(JSON.stringify(captures, null, 2) + '\n'));
    } catch {
      problems.push('captures.json could not be parsed');
    }
  }

  const e2eReports = [];
  for (const rel of findFiles(opts.e2eDir, (name) => name.endsWith('.json'))) {
    if (!rel.includes('playwright-report/') && !rel.includes('results')) continue;
    const summary = summarizePlaywrightJson(path.join(opts.e2eDir, rel));
    if (summary) e2eReports.push({ ...summary, file: rel });
  }
  const demoReport =
    opts.demoDir && existsSync(path.join(opts.demoDir, 'demo-results.json'))
      ? summarizePlaywrightJson(path.join(opts.demoDir, 'demo-results.json'))
      : null;

  const demoOutcome = env.DEMO_OUTCOME && env.DEMO_OUTCOME.length > 0 ? env.DEMO_OUTCOME : 'not-run';
  const successMedia = media.filter((m) => m.source === 'success-demo' && m.included);

  const manifest = {
    schema: SCHEMA,
    advisory: true,
    readOnly: true,
    note: 'Advisory evidence only. Not a required check, not an approval, never used for auto-merge.',
    pullRequest: {
      number: env.PR_NUMBER ? Number(env.PR_NUMBER) || null : null,
      headSha: env.HEAD_SHA || null,
      baseRef: env.BASE_REF || null,
      headRef: env.HEAD_REF ? clean(env.HEAD_REF) : null,
    },
    run: {
      url: env.RUN_URL || null,
      attempt: env.RUN_ATTEMPT ? Number(env.RUN_ATTEMPT) || null : null,
    },
    classification: {
      kind: classification.kind,
      uiBehavior: classification.uiBehavior,
      changedFileCount: changed.length,
      uiFiles: classification.uiFiles.map(clean),
      behaviorFiles: classification.behaviorFiles.map(clean),
    },
    successDemo: {
      outcome: demoOutcome,
      capturedFiles: successMedia.length,
      report: demoReport ? { ...demoReport, file: 'demo-results.json' } : null,
      captures: Array.isArray(captures?.captures)
        ? captures.captures.map((c) => ({
            id: clean(String(c.id ?? '')),
            app: clean(String(c.app ?? '')),
            path: clean(String(c.path ?? '')),
            status: typeof c.status === 'number' ? c.status : null,
            ok: c.ok === true,
            screenshot: c.screenshot ? clean(String(c.screenshot)) : null,
          }))
        : [],
    },
    jobs: jobs.map((j) => ({ name: clean(j.name), conclusion: j.conclusion, status: j.status })),
    commands,
    e2eReports,
    media,
    mediaBytes,
    problems,
  };

  const summary = renderSummary(manifest);
  manifest.redactions = redactions;
  writeFileSync(path.join(out, 'SUMMARY.md'), clean(summary));
  writeFileSync(path.join(out, 'manifest.json'), clean(JSON.stringify(manifest, null, 2) + '\n'));

  // Final scan of every text file written.
  for (const rel of findFiles(out, (name) => /\.(?:md|json|txt)$/.test(name))) {
    const text = readFileSync(path.join(out, rel), 'utf8');
    if (text.includes(EM_DASH)) problems.push('em dash left in ' + rel);
    if (redactSecrets(text).count > 0) problems.push('secret-like value left in ' + rel);
  }
  return { manifest, summary: readFileSync(path.join(out, 'SUMMARY.md'), 'utf8'), problems };
}

/**
 * Render the concise PR verification summary.
 *
 * @param {any} m
 * @returns {string}
 */
export function renderSummary(m) {
  const lines = [];
  const pr = m.pullRequest.number ? 'PR #' + m.pullRequest.number : 'this run';
  lines.push('# PR verification artifact: ' + pr);
  lines.push('');
  lines.push(
    'Advisory evidence only. Not a required check, not an approval, and never used for auto-merge.',
  );
  lines.push('');
  lines.push('- Head: ' + (m.pullRequest.headSha ? m.pullRequest.headSha : 'unknown'));
  lines.push('- Base: ' + (m.pullRequest.baseRef ? m.pullRequest.baseRef : 'unknown'));
  if (m.run.url) lines.push('- Run: ' + m.run.url);
  lines.push(
    '- Change kind: ' +
      m.classification.kind +
      (m.classification.uiBehavior ? ' (UI or behavior change)' : ' (no UI or behavior change)'),
  );
  lines.push('- Changed files: ' + m.classification.changedFileCount);
  lines.push('');
  lines.push('## Success demo (Playwright video and screenshots of passing loads)');
  lines.push('');
  lines.push('- Capture step outcome: ' + m.successDemo.outcome);
  lines.push('- Captured media files: ' + m.successDemo.capturedFiles);
  if (m.successDemo.captures.length > 0) {
    lines.push('');
    lines.push('| Page | Path | HTTP | OK | Screenshot |');
    lines.push('|---|---|---|---|---|');
    for (const c of m.successDemo.captures) {
      lines.push(
        '| ' +
          [
            c.id,
            c.path,
            c.status === null ? '' : String(c.status),
            c.ok ? 'yes' : 'no',
            c.screenshot ?? '',
          ]
            .map(mdCell)
            .join(' | ') +
          ' |',
      );
    }
  }
  lines.push('');
  lines.push('## Verification commands and results');
  lines.push('');
  lines.push('| Check | Job | Command | Job result | Output |');
  lines.push('|---|---|---|---|---|');
  for (const c of m.commands) {
    lines.push(
      '| ' +
        [
          mdCell(c.id),
          mdCell(c.job),
          code(c.command),
          mdCell(c.jobResult),
          c.outputCaptured
            ? mdCell(c.outputFile) + (c.outputTruncated ? ' (truncated)' : '')
            : 'not captured',
        ].join(' | ') +
        ' |',
    );
  }
  lines.push('');
  lines.push('## E2E suite reports');
  lines.push('');
  if (m.e2eReports.length === 0) {
    lines.push('No Playwright JSON reports were found in the E2E artifacts.');
  } else {
    lines.push('| Report | Passed | Failed | Flaky | Skipped |');
    lines.push('|---|---|---|---|---|');
    for (const r of m.e2eReports) {
      lines.push(
        '| ' +
          [r.file, r.expected, r.unexpected, r.flaky, r.skipped]
            .map((v) => mdCell(String(v)))
            .join(' | ') +
          ' |',
      );
    }
  }
  lines.push('');
  lines.push('## Media');
  lines.push('');
  const included = m.media.filter((x) => x.included);
  if (included.length === 0) {
    lines.push('No screenshots, videos or traces were available for this run.');
  } else {
    lines.push('| File | Source | Kind | Bytes |');
    lines.push('|---|---|---|---|');
    for (const x of included) {
      lines.push(
        '| ' + [x.path, x.source, x.kind, x.bytes].map((v) => mdCell(String(v))).join(' | ') + ' |',
      );
    }
  }
  const skipped = m.media.filter((x) => !x.included);
  if (skipped.length > 0) {
    lines.push('', skipped.length + ' media file(s) were skipped by the size limits.');
  }
  if (m.problems.length > 0) {
    lines.push('', '## Notes', '');
    for (const p of m.problems) lines.push('- ' + p);
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function main(argv) {
  const args = parseArgs(argv);
  const mode = args._[0] ?? 'pack';
  if (mode === 'classify') {
    const files = readLines(args['changed-files']);
    const c = classifyChangedFiles(files);
    process.stdout.write('ui_behavior=' + (c.uiBehavior ? 'true' : 'false') + '\n');
    process.stdout.write('kind=' + c.kind + '\n');
    return 0;
  }
  if (mode === 'commands') {
    process.stdout.write(JSON.stringify(VERIFICATION_COMMANDS, null, 2) + '\n');
    return 0;
  }
  if (mode !== 'pack') {
    process.stderr.write('unknown mode ' + mode + '\n');
    return 2;
  }
  const out = args.out ?? 'pr-verification-artifact';
  const env = { ...process.env };
  if (args['demo-outcome']) env.DEMO_OUTCOME = args['demo-outcome'];
  const result = packArtifact({
    out,
    changedFiles: args['changed-files'],
    demoDir: args['demo-dir'],
    e2eDir: args['e2e-dir'],
    jobs: args.jobs,
    logsDir: args['logs-dir'],
    env,
  });
  process.stdout.write(
    'PR_VERIFICATION_ARTIFACT_WRITTEN ' +
      out +
      ' media=' +
      result.manifest.media.filter((x) => x.included).length +
      ' redactions=' +
      result.manifest.redactions +
      '\n',
  );
  if (result.problems.length > 0) {
    for (const p of result.problems) process.stderr.write('PR_VERIFICATION_PROBLEM ' + p + '\n');
    return 1;
  }
  return 0;
}

const isDirect =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  process.exitCode = main(process.argv.slice(2));
}
