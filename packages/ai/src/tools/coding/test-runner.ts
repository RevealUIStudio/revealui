/**
 * test_runner  -  Run tests and return structured results
 *
 * Detects the test framework (Vitest, Jest, Mocha) and runs tests with
 * machine-parseable output. Returns structured pass/fail/skip counts
 * and failure details.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod/v4';
import type { Tool, ToolResult } from '../base.js';
import { buildSafeEnv } from './safe-env.js';
import { getSafetyConfig } from './safety.js';

/** Default timeout: 120 seconds (tests can be slow) */
const DEFAULT_TIMEOUT_MS = 120_000;

/** Max output: 200KB */
const MAX_OUTPUT_BYTES = 200 * 1024;

interface TestFailure {
  name: string;
  file?: string;
  message: string;
}

interface TestSummary {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  duration?: string;
  failures: TestFailure[];
}

type TestFramework = 'vitest' | 'jest' | 'mocha' | 'unknown';

function detectFramework(projectRoot: string): TestFramework {
  const pkgPath = join(projectRoot, 'package.json');
  if (!existsSync(pkgPath)) return 'unknown';

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const deps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
    };
    if (deps.vitest) return 'vitest';
    if (deps.jest || deps['@jest/core']) return 'jest';
    if (deps.mocha) return 'mocha';
  } catch {
    // Fall through
  }
  return 'unknown';
}

/**
 * Validate a user-supplied argument. Only plain path or name characters are
 * allowed, and a leading dash is refused so the value can never be read as an
 * option by the test framework. Metacharacters are rejected, not stripped.
 */
export function isSafeArg(arg: string): boolean {
  return /^[\w./@][\w./@-]*$/.test(arg) && !arg.split('/').includes('..');
}

export interface TestCommand {
  /** Executable to run (no shell is involved) */
  file: string;
  /** Argument vector passed as-is to the executable */
  args: string[];
  /** Human-readable form for results and logs only; never executed */
  display: string;
}

export type BuildTestCommandResult =
  | { ok: true; command: TestCommand }
  | { ok: false; error: string };

/**
 * Build the test command as an argument vector. Returns an error when file or
 * grep contain anything outside the safe character set.
 */
export function buildTestCommand(
  framework: TestFramework,
  file?: string,
  grep?: string,
): BuildTestCommandResult {
  if (file !== undefined && file !== '' && !isSafeArg(file)) {
    return {
      ok: false,
      error: 'Invalid file argument: only letters, digits, . / @ _ - are allowed',
    };
  }
  if (grep !== undefined && grep !== '' && !isSafeArg(grep)) {
    return {
      ok: false,
      error: 'Invalid grep argument: only letters, digits, . / @ _ - are allowed',
    };
  }
  const fileArgs = file ? [file] : [];
  let args: string[];
  let exe = 'npx';
  switch (framework) {
    case 'vitest':
      args = ['vitest', 'run', ...fileArgs, ...(grep ? ['--reporter=verbose'] : []), '--no-color'];
      break;
    case 'jest':
      args = ['jest', ...fileArgs, ...(grep ? ['-t', grep] : []), '--no-color', '--forceExit'];
      break;
    case 'mocha':
      args = ['mocha', ...fileArgs, ...(grep ? ['-t', grep] : []), '--no-color'];
      break;
    default:
      // Try pnpm test as fallback
      exe = 'pnpm';
      args = ['test', ...(file ? ['--', file] : [])];
  }
  return { ok: true, command: { file: exe, args, display: [exe, ...args].join(' ') } };
}

function parseVitestOutput(output: string): TestSummary {
  const failures: TestFailure[] = [];

  // Parse "Tests  X passed | Y failed | Z skipped (W)"
  const summaryMatch = output.match(
    /Tests\s+(?:(\d+)\s+passed)?[^(]*?(?:(\d+)\s+failed)?[^(]*?(?:(\d+)\s+skipped)?[^(]*?\((\d+)\)/,
  );

  const passed = summaryMatch ? Number.parseInt(summaryMatch[1] ?? '0', 10) : 0;
  const failed = summaryMatch ? Number.parseInt(summaryMatch[2] ?? '0', 10) : 0;
  const skipped = summaryMatch ? Number.parseInt(summaryMatch[3] ?? '0', 10) : 0;
  const total = summaryMatch
    ? Number.parseInt(summaryMatch[4] ?? '0', 10)
    : passed + failed + skipped;

  // Parse duration
  const durationMatch = output.match(/Duration\s+([\d.]+s)/);
  const duration = durationMatch?.[1];

  // Parse failure details: "FAIL  path/to/file.test.ts > suite > test name"
  const failureBlocks = output.split(/(?=FAIL\s)/);
  for (const block of failureBlocks) {
    const headerMatch = block.match(/FAIL\s+(.+?)(?:\s+>\s+(.+))?$/m);
    if (headerMatch) {
      const file = headerMatch[1]?.trim();
      const name = headerMatch[2]?.trim() ?? file ?? 'unknown';
      // Extract assertion/error message
      const errorMatch = block.match(/(?:AssertionError|Error|Expected|Received).*$/m);
      const message = errorMatch?.[0]?.trim() ?? 'Test failed';
      failures.push({ name, file, message: message.slice(0, 300) });
    }
  }

  return { passed, failed, skipped, total, duration, failures };
}

function parseGenericOutput(output: string): TestSummary {
  const failures: TestFailure[] = [];

  // Try common patterns
  const passMatch = output.match(/(\d+)\s+(?:passing|passed)/i);
  const failMatch = output.match(/(\d+)\s+(?:failing|failed)/i);
  const skipMatch = output.match(/(\d+)\s+(?:skipped|pending)/i);

  const passed = passMatch ? Number.parseInt(passMatch[1] ?? '0', 10) : 0;
  const failed = failMatch ? Number.parseInt(failMatch[1] ?? '0', 10) : 0;
  const skipped = skipMatch ? Number.parseInt(skipMatch[1] ?? '0', 10) : 0;

  // Extract failure lines
  const lines = output.split('\n');
  let inFailure = false;
  let currentFailure: Partial<TestFailure> = {};

  for (const line of lines) {
    if (/(?:FAIL|✗|✕|×)\s+/.test(line)) {
      if (currentFailure.name) {
        failures.push({
          name: currentFailure.name,
          file: currentFailure.file,
          message: currentFailure.message ?? 'Test failed',
        });
      }
      inFailure = true;
      currentFailure = { name: line.trim().slice(0, 200) };
    } else if (inFailure && /(?:Error|Expected|Received|assert)/i.test(line)) {
      currentFailure.message = line.trim().slice(0, 300);
      inFailure = false;
    }
  }
  if (currentFailure.name) {
    failures.push({
      name: currentFailure.name,
      file: currentFailure.file,
      message: currentFailure.message ?? 'Test failed',
    });
  }

  return {
    passed,
    failed,
    skipped,
    total: passed + failed + skipped,
    failures,
  };
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

/**
 * Run a shell command with a hard timeout, killing the ENTIRE process tree on
 * timeout — not just the direct child.
 *
 * `execSync`'s timeout sends its kill signal only to the immediate child (the
 * shell), so a grandchild (e.g. `pnpm test` → `node …`) is orphaned and keeps
 * running. For a test runner that an agent points at a hanging suite, that
 * leaks a process on every timeout. Spawning detached gives the child its own
 * process group; killing the negative pid (`-pgid`) reaps the whole tree.
 */
function runCommand(
  command: TestCommand,
  opts: { cwd: string; timeoutMs: number; maxBuffer: number; env: NodeJS.ProcessEnv },
): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    // No shell: the executable and its argument vector are passed directly, so
    // shell metacharacters in arguments are never interpreted.
    const child = spawn(command.file, command.args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      detached: true, // own process group so the whole tree is killable
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const killTree = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        // Negative pid targets the process group (created by `detached: true`).
        process.kill(-child.pid, signal);
      } catch {
        // Group already exited — nothing to kill.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGKILL');
    }, opts.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= opts.maxBuffer) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= opts.maxBuffer) stderr += chunk.toString('utf8');
    });

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode, timedOut });
    };

    // `error` fires when the command can't be spawned (e.g. binary not found).
    child.on('error', () => finish(127));
    child.on('close', (code) => finish(code ?? 0));
  });
}

export const testRunnerTool: Tool = {
  name: 'test_runner',
  label: 'Run Tests',
  description:
    'Run tests and return structured results with pass/fail counts and failure details. Auto-detects the test framework (Vitest, Jest, Mocha). Can run all tests or target a specific file.',
  parameters: z.object({
    file: z
      .string()
      .optional()
      .describe('Specific test file or pattern to run (e.g., "src/__tests__/auth.test.ts")'),
    grep: z.string().optional().describe('Filter tests by name pattern'),
    timeout: z
      .number()
      .optional()
      .describe(`Timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS}, max: 300000)`),
  }),

  async execute(params): Promise<ToolResult> {
    const { file, grep, timeout } = params as {
      file?: string;
      grep?: string;
      timeout?: number;
    };
    const config = getSafetyConfig();
    const timeoutMs = Math.min(timeout ?? DEFAULT_TIMEOUT_MS, 300_000);

    const framework = detectFramework(config.projectRoot);
    const built = buildTestCommand(framework, file, grep);
    if (!built.ok) {
      return { success: false, error: built.error };
    }
    const spec = built.command;
    const command = spec.display;

    const { stdout, stderr, exitCode, timedOut } = await runCommand(spec, {
      cwd: config.projectRoot,
      timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      // Allowlisted env only: the test process must not see server secrets.
      env: buildSafeEnv({
        CI: 'true',
        FORCE_COLOR: '0',
        NODE_OPTIONS: '--experimental-vm-modules',
      }),
    });

    if (timedOut) {
      return {
        success: false,
        error: `Tests timed out after ${timeoutMs}ms`,
        data: {
          framework,
          command,
          exitCode: -1,
          summary: { passed: 0, failed: 0, skipped: 0, total: 0, failures: [] },
        },
      };
    }

    const combined = [stdout, stderr].filter(Boolean).join('\n');

    // Parse results
    const summary: TestSummary =
      framework === 'vitest' ? parseVitestOutput(combined) : parseGenericOutput(combined);

    // Build token-efficient content for LLM
    const statusIcon = summary.failed > 0 ? '✗' : '✓';
    const lines: string[] = [
      `${statusIcon} Tests: ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped (${summary.total} total)`,
    ];
    if (summary.duration) lines.push(`Duration: ${summary.duration}`);
    if (file) lines.push(`File: ${file}`);
    lines.push(`Framework: ${framework}`);

    if (summary.failures.length > 0) {
      lines.push('', 'Failures:');
      for (const f of summary.failures.slice(0, 10)) {
        lines.push(`  ${f.file ? `${f.file}: ` : ''}${f.name}`);
        lines.push(`    ${f.message}`);
      }
      if (summary.failures.length > 10) {
        lines.push(`  ... and ${summary.failures.length - 10} more`);
      }
    }

    return {
      success: summary.failed === 0,
      data: { framework, command, exitCode, summary },
      content: lines.join('\n'),
    };
  },
};
