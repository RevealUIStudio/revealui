#!/usr/bin/env tsx

/**
 * Security Gate  -  Native Security Audit for RevealUI
 *
 * Replaces GitHub Actions security-audit.yml workflow.
 * Runs 5 security checks in parallel with the same logic as the workflow.
 *
 * Usage:
 *   pnpm gate:security            -  run all checks
 *   pnpm gate:security --json     -  output JSON summary to stdout
 *
 * Checks:
 *   1. Dependency vulnerabilities (pnpm audit  -  fail on critical/high)
 *   2. Hardcoded secrets/credentials (git grep patterns)
 *   3. Committed .env files (git ls-files)
 *   4. Auth & authorization patterns (warn only)
 *   5. API security patterns (CORS, rate limiting) (warn only)
 *
 * Reports:
 *   Audit JSON saved to .revealui/security-audit-latest.json (gitignored)
 *
 * Scheduled runs (weekly, outside repo):
 *   0 9 * * 1 cd ~/projects/RevealUI && pnpm gate:security >> .revealui/security-audit.log 2>&1
 *
 * @dependencies
 * - scripts/lib/exec.ts - execCommand for subprocess execution
 * - scripts/lib/errors.ts - ErrorCode enum
 * - scripts/utils/base.ts - createLogger, getProjectRoot
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findApiSecurityIssues } from '@revealui/scripts/analyzers/api-security-analyzer.js';
import { findAuthSecurityIssues } from '@revealui/scripts/analyzers/auth-security-analyzer.js';
import { findCodePatternIssues } from '@revealui/scripts/analyzers/code-pattern-analyzer.js';
import { findSanitizerUsageIssues } from '@revealui/scripts/analyzers/sanitizer-usage-analyzer.js';
import { ErrorCode } from '@revealui/scripts/errors.js';
import { execCommand } from '@revealui/scripts/exec.js';
import { createLogger, getProjectRoot } from '../utils/base.js';

const logger = createLogger();

// =============================================================================
// Types
// =============================================================================

interface CheckResult {
  name: string;
  status: 'pass' | 'fail' | 'warn' | 'skip';
  durationMs: number;
  detail?: string;
  showDetailOnPass?: boolean;
}

const AuditSeverities = ['info', 'low', 'moderate', 'high', 'critical'] as const;
type AuditCounts = Record<(typeof AuditSeverities)[number], number>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Validate the pnpm 10 JSON report, never an error envelope or partial summary.
 * Contract: pnpm/pnpm v10.28.2 lockfile/audit/src/types.ts and
 * lockfile/plugin-commands-audit/src/audit.ts. JSON exit1 includes info/low;
 * --audit-level filters only text output. Counts can exceed advisory records
 * (dependency paths and pnpm ignore configuration), so they are not equated.
 */
function parseAuditCounts(raw: string): AuditCounts {
  const report: unknown = JSON.parse(raw);
  if (
    !isRecord(report) ||
    'error' in report ||
    !Array.isArray(report.actions) ||
    !Array.isArray(report.muted) ||
    !isRecord(report.advisories) ||
    !isRecord(report.metadata) ||
    !isRecord(report.metadata.vulnerabilities)
  ) {
    throw new Error('Invalid audit report envelope');
  }
  const metadata = report.metadata;
  for (const action of report.actions) {
    // The maintained pnpm response fixtures omit isMajor and omit target on
    // review actions, despite the upstream TypeScript interface requiring both.
    if (
      !isRecord(action) ||
      typeof action.action !== 'string' ||
      !['update', 'install', 'review'].includes(action.action) ||
      typeof action.module !== 'string' ||
      (action.action !== 'review' && typeof action.target !== 'string') ||
      ('target' in action && typeof action.target !== 'string') ||
      ('isMajor' in action && typeof action.isMajor !== 'boolean') ||
      !Array.isArray(action.resolves) ||
      action.resolves.some(
        (resolution) =>
          !(isRecord(resolution) && isCount(resolution.id)) ||
          typeof resolution.path !== 'string' ||
          typeof resolution.dev !== 'boolean' ||
          typeof resolution.optional !== 'boolean' ||
          typeof resolution.bundled !== 'boolean',
      )
    ) {
      throw new Error('Invalid audit action');
    }
  }
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'totalDependencies',
  ]) {
    if (!isCount(metadata[field])) throw new Error('Invalid audit dependency counts');
  }
  const counts = metadata.vulnerabilities as Record<string, unknown>;
  for (const severity of AuditSeverities) {
    if (!isCount(counts[severity])) throw new Error('Invalid audit vulnerability counts');
  }
  // Reject unknown count fields rather than ignoring a future report severity.
  if (Object.keys(counts).some((key) => !AuditSeverities.some((severity) => severity === key))) {
    throw new Error('Unsupported audit severity');
  }
  for (const advisory of Object.values(report.advisories)) {
    if (
      !isRecord(advisory) ||
      typeof advisory.module_name !== 'string' ||
      !advisory.module_name ||
      typeof advisory.severity !== 'string' ||
      !AuditSeverities.some((severity) => severity === advisory.severity) ||
      typeof advisory.patched_versions !== 'string' ||
      !Array.isArray(advisory.findings) ||
      advisory.findings.length === 0 ||
      advisory.findings.some(
        (finding) =>
          !isRecord(finding) ||
          typeof finding.version !== 'string' ||
          !Array.isArray(finding.paths) ||
          finding.paths.some((path) => typeof path !== 'string'),
      )
    ) {
      throw new Error('Invalid audit advisory');
    }
    if ((counts[advisory.severity] as number) === 0) {
      throw new Error('Audit advisory contradicts vulnerability counts');
    }
  }
  const total = Object.values(counts).reduce<number>((sum, count) => sum + (count as number), 0);
  if (!Number.isSafeInteger(total)) throw new Error('Invalid audit vulnerability total');
  return counts as AuditCounts;
}

// =============================================================================
// Security Checks
// =============================================================================

/**
 * Check 1: Dependency vulnerability scan
 * Fails on critical or high severity; warns on moderate.
 */
export async function checkDependencyAudit(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();

  const result = await execCommand('pnpm', ['audit', '--audit-level=moderate', '--json'], {
    capture: true,
    cwd: projectRoot,
  });

  const durationMs = performance.now() - start;
  const raw = result.stdout ?? '';

  // Save report for CI artifacts
  const reportDir = join(projectRoot, '.revealui');
  try {
    await mkdir(reportDir, { recursive: true });
    await writeFile(join(reportDir, 'security-audit-latest.json'), raw, 'utf8');
  } catch {
    // Non-fatal
  }

  // A normal process close is required even when stdout looks like a report.
  // Never turn simulation, startup failure, deadline or signal into evidence.
  if (
    (result.simulated !== undefined && result.simulated !== false) ||
    result.timedOut !== false ||
    result.signal !== undefined ||
    (result.exitCode !== 0 && result.exitCode !== 1) ||
    result.processExitCode !== result.exitCode ||
    result.success !== (result.exitCode === 0)
  ) {
    return {
      name: 'Dependency audit',
      status: 'fail',
      durationMs,
      detail: 'Dependency audit did not complete normally; no valid audit evidence.',
    };
  }

  let counts: AuditCounts;
  try {
    counts = parseAuditCounts(raw);
  } catch {
    // Do not echo registry response bodies or subprocess messages into logs.
    return {
      name: 'Dependency audit',
      status: 'fail',
      durationMs,
      detail: 'Dependency audit returned an invalid or incomplete pnpm report.',
    };
  }
  const { critical, high, moderate, low, info } = counts;
  const total = critical + high + moderate + low + info;
  if (result.exitCode !== (total > 0 ? 1 : 0)) {
    return {
      name: 'Dependency audit',
      status: 'fail',
      durationMs,
      detail: 'Dependency audit exit status contradicts its vulnerability report.',
    };
  }
  const summary = `critical=${critical} high=${high} moderate=${moderate} low=${low} info=${info}`;
  if (critical > 0 || high > 0) {
    return {
      name: 'Dependency audit',
      status: 'fail',
      durationMs,
      detail: `Found high or critical vulnerabilities: ${summary}. Run 'pnpm audit' for details.`,
    };
  }
  if (moderate > 0) {
    return {
      name: 'Dependency audit',
      status: 'warn',
      durationMs,
      detail: `Found moderate vulnerabilities: ${summary}. Run 'pnpm audit' for details.`,
    };
  }
  return { name: 'Dependency audit', status: 'pass', durationMs, detail: summary };
}

/**
 * Check 2: Hardcoded secrets/credentials scan
 * Fails if any pattern matches in non-excluded files.
 */
async function checkSecretscan(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();

  const patterns = [
    'password\\s*=\\s*[\'"][^\'"]{8,}',
    'api[_-]?key\\s*=\\s*[\'"][^\'"]{20,}',
    'secret\\s*=\\s*[\'"][^\'"]{20,}',
    'token\\s*=\\s*[\'"][^\'"]{20,}',
    'private[_-]?key\\s*=\\s*[\'"][^\'"]{20,}',
    'AKIA[0-9A-Z]{16}',
    'AIza[0-9A-Za-z\\-_]{35}',
    'sk_live_[0-9a-zA-Z]{24}',
    'sk_test_[0-9a-zA-Z]{24}',
    'postgres://[^@]+:[^@]+@',
    'mysql://[^@]+:[^@]+@',
    'mongodb://[^@]+:[^@]+@',
  ];

  // Combine into a single alternation for one git grep call
  const combined = patterns.join('|');

  const result = await execCommand(
    'git',
    [
      'grep',
      '-iE',
      combined,
      '--',
      ':!*.lock',
      ':!*.md',
      ':!.github/workflows/*',
      ':!*.test.*',
      ':!*.spec.*',
      ':!*.test-d.*',
      ':!*.e2e.*',
      ':!.env.template',
      ':!*/__tests__/**',
      ':!e2e/**',
      ':!*.sh',
      ':!scripts/**',
      ':!**/load-tests/**',
      ':!**/generators/**',
      ':!*.env.example',
      ':!**/config.toml',
    ],
    { capture: true, cwd: projectRoot },
  );

  const durationMs = performance.now() - start;

  // git grep exits 1 when no matches found (that's the "pass" case).
  // Filter out comment lines (JSDoc `* ...` and single-line `// ...`) to eliminate
  // false positives from documentation examples (e.g. postgres://user:pass@host in a docstring).
  const rawMatches = (result.stdout ?? '').trim();
  const realMatches = rawMatches
    ? rawMatches.split('\n').filter((line) => {
        const content = line.replace(/^[^:]+:/, '').trimStart();
        // Exclude comments and UI placeholder attributes (not real credentials)
        if (content.startsWith('* ') || content.startsWith('//') || content.startsWith('#'))
          return false;
        if (/placeholder\s*=\s*["']/.test(content)) return false;
        return true;
      })
    : [];

  if (realMatches.length > 0) {
    const preview = realMatches.slice(0, 5);
    return {
      name: 'Secrets scan',
      status: 'fail',
      durationMs,
      detail: `Potential secrets found. First matches:\n${preview.map((l) => `    ${l}`).join('\n')}`,
    };
  }

  return { name: 'Secrets scan', status: 'pass', durationMs };
}

/**
 * Check 3: Committed .env files
 * Fails if any .env file (not .env.template/.env.production.example) is tracked by git.
 */
async function checkEnvFiles(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();

  const result = await execCommand('git', ['ls-files'], { capture: true, cwd: projectRoot });

  const durationMs = performance.now() - start;

  // Files that are intentionally committed and not secrets:
  // - .env.template: placeholder structure for onboarding, contains no real values
  // - .env.production.example: production deployment template (no real values)
  // Local/test files such as .env.test stay untracked (.gitignore .env.*).
  const AllowedEnvFiles = new Set(['.env.template', '.env.production.example']);

  const lines = (result.stdout ?? '').split('\n');
  const envFiles = lines.filter((f) => /^\.env(\.[^.]+)?$/.test(f) && !AllowedEnvFiles.has(f));

  if (envFiles.length > 0) {
    return {
      name: 'Env file check',
      status: 'fail',
      durationMs,
      detail: `Committed .env files found: ${envFiles.join(', ')}. Add to .gitignore.`,
    };
  }

  return { name: 'Env file check', status: 'pass', durationMs };
}

/**
 * Check 4: Auth & authorization patterns (warn-only)
 * Uses AST-based analysis for auth/security code smells to avoid regex false positives.
 */
async function checkAuthPatterns(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();
  const issues: string[] = [];
  const findings = findAuthSecurityIssues(projectRoot);

  const byKind = {
    hardcodedJwtSecret: findings.filter((issue) => issue.kind === 'hardcoded-jwt-secret'),
    weakPasswordRequirement: findings.filter((issue) => issue.kind === 'weak-password-requirement'),
    plaintextPasswordStorage: findings.filter(
      (issue) => issue.kind === 'plaintext-password-storage',
    ),
  };

  if (byKind.hardcodedJwtSecret.length > 0) {
    issues.push(
      `Potential hardcoded JWT secrets: ${byKind.hardcodedJwtSecret
        .slice(0, 3)
        .map((issue) => `${issue.file}:${issue.line}`)
        .join(', ')}`,
    );
  }

  if (byKind.weakPasswordRequirement.length > 0) {
    issues.push(
      `Weak password length requirements (< 8 chars): ${byKind.weakPasswordRequirement
        .slice(0, 3)
        .map((issue) => `${issue.file}:${issue.line}`)
        .join(', ')}`,
    );
  }

  if (byKind.plaintextPasswordStorage.length > 0) {
    issues.push(
      `Potential plaintext password storage: ${byKind.plaintextPasswordStorage
        .slice(0, 3)
        .map((issue) => `${issue.file}:${issue.line}`)
        .join(', ')}`,
    );
  }

  const durationMs = performance.now() - start;

  if (issues.length > 0) {
    return {
      name: 'Auth patterns',
      status: 'warn',
      durationMs,
      detail: `${issues.join('; ')}. Manual review required.`,
    };
  }

  return { name: 'Auth patterns', status: 'pass', durationMs };
}

/**
 * Check 5: API security patterns (warn-only)
 * Uses AST-based analysis for CORS wildcard usage and a coarse inventory check for rate limiting.
 */
async function checkApiSecurity(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();
  const issues: string[] = [];
  const findings = findApiSecurityIssues(projectRoot);
  const corsWildcards = findings.filter((issue) => issue.kind === 'cors-wildcard');

  if (corsWildcards.length > 0) {
    issues.push(
      `Potential CORS wildcard (*) usage: ${corsWildcards
        .slice(0, 3)
        .map((issue) => `${issue.file}:${issue.line}`)
        .join(', ')}`,
    );
  }

  // Rate limiting presence
  const rateLimitResult = await execCommand(
    'git',
    ['grep', '-rl', 'rateLimit\\|rate-limit\\|upstash', '--', 'apps/'],
    { capture: true, cwd: projectRoot },
  );
  if (!(rateLimitResult.stdout ?? '').trim()) {
    issues.push('No rate limiting detected in apps/  -  consider adding to prevent abuse');
  }

  const durationMs = performance.now() - start;

  if (issues.length > 0) {
    return {
      name: 'API security',
      status: 'warn',
      durationMs,
      detail: issues.join('; '),
    };
  }

  return { name: 'API security', status: 'pass', durationMs };
}

/**
 * Check 7: Dangerous code patterns (warn-only)
 * AST-based detection of execSync with string interpolation, TOCTOU races,
 * and catastrophic backtracking regex patterns.
 */
async function checkCodePatterns(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();
  const findings = findCodePatternIssues(projectRoot);
  const durationMs = performance.now() - start;

  const byKind = {
    execSync: findings.filter((f) => f.kind === 'exec-sync-string'),
    toctou: findings.filter((f) => f.kind === 'toctou-stat-read'),
    redos: findings.filter((f) => f.kind === 'redos-regex'),
  };

  const parts: string[] = [];

  if (byKind.execSync.length > 0) {
    parts.push(
      `execSync with string interpolation (${byKind.execSync.length}): ${byKind.execSync
        .slice(0, 3)
        .map((f) => `${f.file}:${f.line}`)
        .join(', ')}`,
    );
  }

  if (byKind.toctou.length > 0) {
    parts.push(
      `TOCTOU stat-then-read (${byKind.toctou.length}): ${byKind.toctou
        .slice(0, 3)
        .map((f) => `${f.file}:${f.line}`)
        .join(', ')}`,
    );
  }

  if (byKind.redos.length > 0) {
    parts.push(
      `ReDoS-candidate regex (${byKind.redos.length}): ${byKind.redos
        .slice(0, 3)
        .map((f) => `${f.file}:${f.line}`)
        .join(', ')}`,
    );
  }

  if (parts.length > 0) {
    return {
      name: 'Code patterns',
      status: 'warn',
      durationMs,
      detail: parts.join('; '),
    };
  }

  return { name: 'Code patterns', status: 'pass', durationMs };
}

/**
 * Check 8: Ad-hoc sanitizer detection (warn-only)
 * Flags sanitization logic outside @revealui/security and direct unsafe sink usage.
 */
async function checkSanitizerUsage(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();
  const findings = findSanitizerUsageIssues(projectRoot);
  const durationMs = performance.now() - start;

  if (findings.length > 0) {
    const preview = findings
      .slice(0, 5)
      .map((f) => `${f.file}:${f.line}`)
      .join(', ');
    return {
      name: 'Sanitizer usage',
      status: 'warn',
      durationMs,
      detail: `Ad-hoc sanitizers detected (${findings.length}): ${preview}. Use @revealui/security helpers.`,
    };
  }

  return { name: 'Sanitizer usage', status: 'pass', durationMs };
}

async function checkLocalPathLeaks(projectRoot: string): Promise<CheckResult> {
  const start = performance.now();
  const violations: string[] = [];

  // Detect hardcoded home directory paths in tracked source files
  // Searches for /home/<user>/ patterns that shouldn't be committed
  const result = await execCommand(
    'git',
    [
      'grep',
      '-rn',
      '/home/[a-z]',
      '--',
      'apps/',
      'packages/',
      'scripts/',
      ':!scripts/agent/',
      ':!**/node_modules/**',
      ':!**/*.test.*',
      ':!**/*.spec.*',
    ],
    { capture: true, cwd: projectRoot },
  );

  const output = (result.stdout ?? '').trim();
  if (output) {
    for (const line of output.split('\n')) {
      // Skip comments that are generic examples (e.g. "# /home/user/...")
      if (line.includes('/home/user/')) continue;
      // Skip lines that are just using $HOME
      if (line.includes('$HOME')) continue;
      violations.push(line);
    }
  }

  const durationMs = performance.now() - start;

  if (violations.length > 0) {
    return {
      name: 'Local path leaks',
      status: 'fail',
      durationMs,
      detail: `${violations.length} file(s) contain hardcoded local paths:\n${violations.slice(0, 5).join('\n')}`,
    };
  }

  return { name: 'Local path leaks', status: 'pass', durationMs };
}

// =============================================================================
// Summary
// =============================================================================

const STATUS_ICON: Record<string, string> = {
  pass: '\u2713',
  fail: '\u2717',
  warn: '\u26A0',
  skip: '\u2013',
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function printSummary(results: CheckResult[], totalMs: number): void {
  const failed = results.some((r) => r.status === 'fail');

  logger.header('Security Gate Summary');

  for (const r of results) {
    const icon = STATUS_ICON[r.status];
    const duration = formatDuration(r.durationMs);
    const suffix = r.status === 'warn' ? '  (warning)' : '';
    const pad = ' '.repeat(Math.max(1, 24 - r.name.length));
    console.log(`  ${icon} ${r.name}${pad}${duration}${suffix}`);
    if (r.detail && (r.status === 'fail' || r.status === 'warn' || r.showDetailOnPass)) {
      const lines = r.detail.split('\n');
      for (const line of lines) {
        console.log(`       ${line}`);
      }
    }
  }

  console.log('='.repeat(60));
  console.log(`  Total: ${formatDuration(totalMs)}`);
  console.log(`  Result: ${failed ? 'FAIL' : 'PASS'}`);
  console.log('='.repeat(60));
}

// =============================================================================
// Gate Logic
// =============================================================================

export async function gate(): Promise<void> {
  const projectRoot = await getProjectRoot(import.meta.url);
  const outputJson = process.argv.includes('--json');

  if (!outputJson) {
    logger.header('RevealUI Security Gate');
    console.log('');
  }

  const totalStart = performance.now();

  // Run all checks in parallel (mirrors GitHub Actions parallel jobs)
  const results = await Promise.all([
    checkDependencyAudit(projectRoot),
    checkSecretscan(projectRoot),
    checkEnvFiles(projectRoot),
    checkLocalPathLeaks(projectRoot),
    checkAuthPatterns(projectRoot),
    checkApiSecurity(projectRoot),
    checkCodePatterns(projectRoot),
    checkSanitizerUsage(projectRoot),
  ]);

  const totalMs = performance.now() - totalStart;

  if (outputJson) {
    console.log(
      JSON.stringify(
        { results, totalMs, passed: !results.some((r) => r.status === 'fail') },
        null,
        2,
      ),
    );
    if (results.some((r) => r.status === 'fail')) process.exit(ErrorCode.VALIDATION_ERROR);
    return;
  }

  printSummary(results, totalMs);

  // Critical checks: dependency audit, secrets scan, env file check
  const criticalFailed = results
    .filter((r) =>
      ['Dependency audit', 'Secrets scan', 'Env file check', 'Local path leaks'].includes(r.name),
    )
    .some((r) => r.status === 'fail');

  if (criticalFailed) {
    logger.error('Critical security checks failed');
    process.exit(ErrorCode.VALIDATION_ERROR);
  }
}

// =============================================================================
// Entry Point
// =============================================================================

async function main(): Promise<void> {
  try {
    await gate();
  } catch (error) {
    logger.error(`Security gate failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(ErrorCode.EXECUTION_ERROR);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
