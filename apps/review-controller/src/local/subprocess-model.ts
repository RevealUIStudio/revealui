import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { GitHubAppError } from '../github-app.js';
import { isLaptopModelId, type LaptopModelRequest, type LaptopModelRunner } from './model-stage.js';
import { isJsonObject, parseStrictJson } from './strict-json.js';
import { asciiLower, isAsciiLetterCode, isDigitCode } from './text-shape.js';

/**
 * The real model backend: one configured command line, run as a plain
 * inference call (plan section 6). It is a LaptopModelRunner, so the model
 * stage and the M1 tool-off probe drive it exactly like any other backend.
 *
 * What the runner guarantees, whatever the command does:
 * - the command is an argv array run with shell false, so nothing is parsed
 *   by a shell; argv[0] must be an absolute path, and flags that enable
 *   acting tools, session resume or permission bypass are refused;
 * - the child gets a stripped environment: only the names in envAllow that
 *   the parent has, plus the fixed values in env. A name that looks like a
 *   credential is refused unless it is listed in credentialEnv, so Mode A
 *   (no key in the environment) and Mode B (one named key) are explicit;
 * - the child leads its own process group (detached), and terminate() and the
 *   abort signal stop the whole group: SIGTERM first, then SIGKILL to the
 *   group, so a child that ignores SIGTERM cannot outlive the call; stray
 *   group members are killed as soon as the leader exits;
 * - a hard timeout, a stdout byte cap and a stderr byte cap each stop the
 *   group and fail the call; stderr is never returned or logged;
 * - the prompt goes in on stdin or in a read-only temporary file whose path
 *   replaces the {prompt_file} argument, and the file is removed afterwards;
 * - a non zero exit, a signal or an empty reply fails the call, and the
 *   reply text is the stdout (or one string field of a single JSON object on
 *   stdout). The stage validates the reply; this runner never decides a
 *   verdict.
 */
export const SUBPROCESS_PROMPT_FILE_ARG = '{prompt_file}';
export const SUBPROCESS_DEFAULT_KILL_GRACE_MS = 2000;
export const SUBPROCESS_MAX_ARGV_ENTRIES = 64;
export const SUBPROCESS_MAX_ARG_CHARS = 1024;

/** Flag names (without leading dashes) that no model command line may carry. */
export const SUBPROCESS_FORBIDDEN_FLAGS: readonly string[] = Object.freeze([
  'always-approve',
  'continue',
  'dangerously-skip-permissions',
  'enable-hooks',
  'enable-mcp',
  'enable-skills',
  'enable-tools',
  'mcp-config',
  'no-sandbox',
  'permission-mode=bypass',
  'resume',
  'yolo',
]);

const CREDENTIAL_NAME_PARTS = ['key', 'token', 'secret', 'password', 'credential', 'passwd'];

export type SubprocessReply = { kind: 'stdout' } | { kind: 'json_field'; field: string };

export interface SubprocessModelConfig {
  boundModel: string;
  /** Absolute path of the command, then its arguments, including the tool-off flags. */
  argv: readonly string[];
  /** How the prompt reaches the command. */
  input: 'stdin' | 'file';
  /** Names copied from the parent environment when present. */
  envAllow: readonly string[];
  /** Fixed environment values, set after the allowlist. */
  env: Readonly<Record<string, string>>;
  /** Credential looking names that are allowed (Mode B names its one key here). */
  credentialEnv?: readonly string[];
  reply: SubprocessReply;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  killGraceMs?: number;
  /** Where the prompt file and the working directory are made. Defaults to the temporary directory. */
  tempRoot?: string;
}

/** ASCII letters, digits and underscore, not starting with a digit, 1 to 64 characters. */
function isEnvName(value: string): boolean {
  if (value.length === 0 || value.length > 64 || isDigitCode(value.charCodeAt(0))) return false;
  return isEnvLikeField(value);
}

function looksLikeCredential(name: string): boolean {
  const lower = asciiLower(name);
  return CREDENTIAL_NAME_PARTS.some((part) => lower.includes(part));
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

/** Validate and normalize a backend config. Throws invalid_model_backend_config. */
export function checkSubprocessModelConfig(config: SubprocessModelConfig): SubprocessModelConfig {
  const bad = (): never => {
    throw new GitHubAppError('invalid_model_backend_config');
  };
  const credentialEnv = config.credentialEnv ?? [];
  if (!isLaptopModelId(config.boundModel)) bad();
  if (
    config.argv.length === 0 ||
    config.argv.length > SUBPROCESS_MAX_ARGV_ENTRIES ||
    !isAbsolute(config.argv[0] ?? '')
  )
    bad();
  let usesPromptFile = false;
  for (const arg of config.argv) {
    if (typeof arg !== 'string' || arg.length > SUBPROCESS_MAX_ARG_CHARS || hasNul(arg)) bad();
    if (arg === SUBPROCESS_PROMPT_FILE_ARG) usesPromptFile = true;
    if (arg.startsWith('--')) {
      const flag = arg.slice(2);
      const name = flag.split('=', 1)[0] ?? '';
      if (SUBPROCESS_FORBIDDEN_FLAGS.includes(flag) || SUBPROCESS_FORBIDDEN_FLAGS.includes(name))
        bad();
    }
  }
  if (usesPromptFile !== (config.input === 'file')) bad();
  if (config.input !== 'stdin' && config.input !== 'file') bad();
  for (const name of [...config.envAllow, ...Object.keys(config.env), ...credentialEnv]) {
    if (!isEnvName(name)) bad();
    if (looksLikeCredential(name) && !credentialEnv.includes(name)) bad();
  }
  for (const value of Object.values(config.env)) if (hasNul(value)) bad();
  if (config.reply.kind === 'json_field' && !isEnvLikeField(config.reply.field)) bad();
  for (const limit of [config.timeoutMs, config.maxStdoutBytes, config.maxStderrBytes])
    if (!Number.isSafeInteger(limit) || limit <= 0) bad();
  if (
    config.killGraceMs !== undefined &&
    !(Number.isSafeInteger(config.killGraceMs) && config.killGraceMs > 0)
  )
    bad();
  if (config.tempRoot !== undefined && !isAbsolute(config.tempRoot)) bad();
  return config;
}

function isEnvLikeField(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (!(isAsciiLetterCode(code) || isDigitCode(code) || code === 0x5f)) return false;
  }
  return true;
}

/** The exact environment the child receives. Pure, so a test can pin it. */
export function buildSubprocessEnvironment(
  config: Pick<SubprocessModelConfig, 'envAllow' | 'env'>,
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of config.envAllow) {
    const value = parent[name];
    if (typeof value === 'string' && !hasNul(value)) result[name] = value;
  }
  for (const [name, value] of Object.entries(config.env)) result[name] = value;
  return result;
}

/** The final argv, with the prompt file path in place of its placeholder. */
export function buildSubprocessArgv(
  config: Pick<SubprocessModelConfig, 'argv'>,
  promptFile: string | null,
): string[] {
  return config.argv.map((arg) =>
    arg === SUBPROCESS_PROMPT_FILE_ARG && promptFile !== null ? promptFile : arg,
  );
}

function extractReply(stdout: string, reply: SubprocessReply): string {
  if (reply.kind === 'stdout') return stdout;
  let parsed: unknown;
  try {
    parsed = parseStrictJson(stdout);
  } catch {
    throw new GitHubAppError('model_reply_unparseable');
  }
  const value = isJsonObject(parsed) ? parsed[reply.field] : undefined;
  if (typeof value !== 'string') throw new GitHubAppError('model_reply_unparseable');
  return value;
}

interface ActiveChild {
  pid: number;
  exited: Promise<void>;
  killGroup(signal: NodeJS.Signals): void;
}

/** A model backend that runs one command per call. At most one call at a time. */
export class SubprocessModelRunner implements LaptopModelRunner {
  readonly boundModel: string;
  private active: ActiveChild | null = null;
  private busy = false;
  private readonly config: SubprocessModelConfig;
  private readonly parentEnv: Readonly<Record<string, string | undefined>>;

  constructor(
    config: SubprocessModelConfig,
    parentEnv: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    this.config = checkSubprocessModelConfig(config);
    this.boundModel = config.boundModel;
    this.parentEnv = parentEnv;
  }

  async complete(request: LaptopModelRequest): Promise<string> {
    if (this.busy) throw new GitHubAppError('model_backend_busy');
    this.busy = true;
    const { config } = this;
    const graceMs = config.killGraceMs ?? SUBPROCESS_DEFAULT_KILL_GRACE_MS;
    const payload = `${request.system}\n\n${request.prompt}`;
    let workDir = '';
    try {
      workDir = await mkdtemp(join(config.tempRoot ?? tmpdir(), 'rvw-model-'));
      let promptFile: string | null = null;
      if (config.input === 'file') {
        promptFile = join(workDir, 'prompt.txt');
        await writeFile(promptFile, payload, { flag: 'wx', mode: 0o400 });
        await chmod(promptFile, 0o400);
      }
      const argv = buildSubprocessArgv(config, promptFile);
      return await this.run(argv, payload, workDir, request, graceMs);
    } finally {
      if (workDir !== '') await rm(workDir, { recursive: true, force: true });
      this.busy = false;
    }
  }

  private run(
    argv: string[],
    payload: string,
    cwd: string,
    request: LaptopModelRequest,
    graceMs: number,
  ): Promise<string> {
    const { config } = this;
    return new Promise<string>((resolve, reject) => {
      const command = argv[0] as string;
      const child = spawn(command, argv.slice(1), {
        shell: false,
        detached: true,
        cwd,
        env: buildSubprocessEnvironment(config, this.parentEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const pid = child.pid;
      if (pid === undefined) {
        child.on('error', () => undefined);
        reject(new GitHubAppError('model_spawn_failed'));
        return;
      }
      const killGroup = (signal: NodeJS.Signals): void => {
        try {
          process.kill(-pid, signal);
        } catch {
          // The group is already gone.
        }
      };
      let failure: GitHubAppError | null = null;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = (code: string): void => {
        if (failure === null) failure = new GitHubAppError(code);
        killGroup('SIGTERM');
        killTimer ??= setTimeout(() => killGroup('SIGKILL'), graceMs);
      };
      const timeout = setTimeout(() => stop('model_timeout'), config.timeoutMs);
      const onAbort = (): void => stop('model_aborted');
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener('abort', onAbort, { once: true });

      const exited = new Promise<void>((done) => {
        child.once('exit', () => {
          // Stray members of the group would hold the pipes open; end them now.
          killGroup('SIGKILL');
          done();
        });
        child.once('error', () => done());
      });
      this.active = { pid, exited, killGroup };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > config.maxStdoutBytes) stop('model_output_too_large');
        else stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > config.maxStderrBytes) stop('model_stderr_too_large');
        else stderr.push(chunk);
      });
      child.stdin.on('error', () => undefined);
      child.on('error', () => {
        if (failure === null) failure = new GitHubAppError('model_spawn_failed');
      });
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        if (killTimer !== undefined) clearTimeout(killTimer);
        request.signal.removeEventListener('abort', onAbort);
        this.active = null;
        if (failure !== null) return reject(failure);
        if (code !== 0 || signal !== null)
          return reject(new GitHubAppError('model_process_failed'));
        let text: string;
        try {
          text = extractReply(Buffer.concat(stdout).toString('utf8'), config.reply);
        } catch (error) {
          return reject(error);
        }
        if (text.trim().length === 0) return reject(new GitHubAppError('model_reply_empty'));
        resolve(text);
      });
      if (config.input === 'stdin') child.stdin.end(payload);
      else child.stdin.end();
    });
  }

  /**
   * Hard stop: SIGTERM to the whole process group, then SIGKILL to the group
   * if the leader has not exited within the grace period, then wait for the
   * leader. complete() settles once the child's pipes close.
   */
  async terminate(): Promise<void> {
    const active = this.active;
    if (active === null) return;
    const graceMs = this.config.killGraceMs ?? SUBPROCESS_DEFAULT_KILL_GRACE_MS;
    active.killGroup('SIGTERM');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      active.exited.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), graceMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      active.killGroup('SIGKILL');
      await active.exited;
    }
  }
}

export function createSubprocessModelRunner(
  config: SubprocessModelConfig,
  parentEnv?: Readonly<Record<string, string | undefined>>,
): SubprocessModelRunner {
  return new SubprocessModelRunner(config, parentEnv);
}
