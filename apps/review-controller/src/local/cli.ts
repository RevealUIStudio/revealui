import { createPrivateKey } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GitHubAppClient, GitHubAppError } from '../github-app.js';
import { readReviewerMode } from '../review-model.js';
import {
  type AdversarialFixture,
  loadAdversarialFixtures,
  runAdversarialFixtures,
} from './adversarial.js';
import {
  type AuditAnchorConfig,
  type AuditCheckpointBody,
  appendSignedCheckpoint,
  emitCheckpointCandidate,
  pruneAuditLog,
  readAnchoredAudit,
} from './audit-anchor.js';
import { LAPTOP_REVIEW_REPOSITORY, runLaptopFetch } from './fetcher.js';
import { defaultInstallConfig, type InstallConfig, installSpec } from './install-spec.js';
import {
  applyInstall,
  checkInstall,
  createFileSystemProbe,
  createSystemExecutor,
  describeOp,
  planInstall,
} from './installer.js';
import { type LaptopReviewerConfig, loadLaptopReviewerConfig } from './laptop-config.js';
import { canonicalJson } from './manifest.js';
import {
  isLaptopModelId,
  type LaptopModelRunner,
  MODEL_RECORD_FILE,
  runLaptopModelStage,
} from './model-stage.js';
import {
  defaultOpenRouterRunDeps,
  type OpenRouterRunDeps,
  runOpenRouter,
} from './openrouter-runner.js';
import {
  AUDIT_LOG_FILE,
  laptopPosterGitHubClient,
  POSTER_LOCK_FILE,
  runLaptopPoster,
} from './poster.js';
import { withExclusiveLock } from './private-file.js';
import { buildLaptopQualification, encodeLaptopQualification } from './qualification.js';
import { loadRoundState } from './rounds.js';
import { isSpoolEntryName } from './spool.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './strict-json.js';
import {
  createSubprocessModelRunner,
  type SubprocessModelConfig,
  type SubprocessReply,
} from './subprocess-model.js';
import { runLaptopToolOffProbe } from './tool-off-probe.js';

/**
 * The laptop reviewer command line (plan sections 5 to 7 and 12). One entry
 * point with one subcommand per stage, run by the systemd units as the stage
 * user:
 *
 *   fetch            read open pull requests into test by API, write spool input
 *   model            run the pinned model command over spool input, write model.json
 *   post             post at most one review per exact head, append the audit log
 *   qualify          run the M1 tool-off probe and the adversarial fixtures
 *   audit-verify     verify the audit log against the signed checkpoints
 *   audit-checkpoint emit a candidate (poster user) or sign one (owner)
 *   audit-prune      drop entries older than 90 days behind a signed checkpoint
 *   install          dry run, check or apply the users, spool and unit files
 *   openrouter-run   the OpenRouter model command (Mode B), run by the model
 *                    stage from model-backend.json, never by a unit directly
 *
 * Output is one JSON line per result made of codes and numbers only: never a
 * secret, a title, a branch, file text or model text. Errors print a code,
 * never a message. Nothing here reads a credential from the command line or
 * the environment: the App key and the model API key arrive as systemd
 * credential files (the App key may also come on stdin), and the model
 * command is a root owned file.
 */
export const CLI_SUBCOMMANDS = [
  'fetch',
  'model',
  'post',
  'qualify',
  'audit-verify',
  'audit-checkpoint',
  'audit-prune',
  'install',
  'openrouter-run',
] as const;

export class CliUsageError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export interface CliDeps {
  env: Readonly<Record<string, string | undefined>>;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin: () => Promise<string>;
  /** The GitHub client for one stage. Tests inject a fake. */
  githubClient: (input: {
    role: 'fetcher' | 'reviewer';
    appId: number;
    installationId: number;
    repositoryId: number;
    privateKey: string;
  }) => GitHubAppClient;
  modelRunner: (config: SubprocessModelConfig) => LaptopModelRunner;
  /** Stdin, the credential file, fetch and raw output for openrouter-run. Tests inject fakes. */
  openRouter?: OpenRouterRunDeps;
}

export function defaultCliDeps(): CliDeps {
  return {
    env: process.env,
    now: () => new Date(),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
    githubClient: (input) =>
      new GitHubAppClient({
        appId: input.appId,
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        repositoryFullName: LAPTOP_REVIEW_REPOSITORY,
        privateKey: input.privateKey,
        role: input.role,
      }),
    modelRunner: (config) => createSubprocessModelRunner(config),
  };
}

interface FlagSpec {
  values: readonly string[];
  switches?: readonly string[];
}

/** Strict flag parsing: known names only, each at most once, values never start with two dashes. */
export function parseFlags(argv: readonly string[], spec: FlagSpec): Map<string, string> {
  const flags = new Map<string, string>();
  const switches = spec.switches ?? [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? '';
    if (!arg.startsWith('--')) throw new CliUsageError('unexpected_argument');
    const name = arg.slice(2);
    if (flags.has(name)) throw new CliUsageError('duplicate_flag');
    if (switches.includes(name)) {
      flags.set(name, 'true');
      continue;
    }
    const value = argv[index + 1];
    if (!spec.values.includes(name)) throw new CliUsageError('unknown_flag');
    if (value === undefined || value.startsWith('--'))
      throw new CliUsageError('missing_flag_value');
    flags.set(name, value);
    index++;
  }
  return flags;
}

function need(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined) throw new CliUsageError(`missing_flag_${name.split('-').join('_')}`);
  return value;
}

function needPath(flags: Map<string, string>, name: string): string {
  const value = need(flags, name);
  if (!isAbsolute(value)) throw new CliUsageError('path_not_absolute');
  return value;
}

function positiveInt(text: string | undefined, code: string): number {
  const value = Number(text);
  if (text === undefined || text.length === 0 || !Number.isSafeInteger(value) || value <= 0)
    throw new CliUsageError(code);
  return value;
}

function line(deps: CliDeps, value: Record<string, unknown>): void {
  deps.out(canonicalJson(value));
}

/** The App key: a systemd credential file, or stdin with --key-stdin. Never an argument or an env value. */
async function readAppKey(deps: CliDeps, flags: Map<string, string>): Promise<string> {
  let text: string;
  if (flags.has('key-stdin')) text = await deps.readStdin();
  else {
    const directory = deps.env.CREDENTIALS_DIRECTORY;
    if (directory === undefined || !isAbsolute(directory))
      throw new CliUsageError('credential_not_provided');
    try {
      text = await readFile(join(directory, 'app-key'), 'utf8');
    } catch {
      throw new CliUsageError('credential_not_provided');
    }
  }
  if (text.trim().length === 0 || text.length > 16 * 1024)
    throw new CliUsageError('credential_not_provided');
  return text;
}

function appIds(deps: CliDeps): { appId: number; installationId: number; repositoryId: number } {
  return {
    appId: positiveInt(deps.env.RVW_APP_ID, 'app_id_not_configured'),
    installationId: positiveInt(deps.env.RVW_INSTALLATION_ID, 'installation_id_not_configured'),
    repositoryId: positiveInt(deps.env.RVW_REPOSITORY_ID, 'repository_id_not_configured'),
  };
}

async function listSpoolEntries(directory: string): Promise<string[]> {
  const names = await readdir(directory);
  const entries: string[] = [];
  for (const name of names.sort()) {
    if (!isSpoolEntryName(name)) continue;
    if ((await stat(join(directory, name))).isDirectory()) entries.push(name);
  }
  return entries;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The pinned model command, read from a root owned JSON file. Strict keys, no unknown field. */
export async function loadModelBackendConfig(
  path: string,
  laptop: LaptopReviewerConfig,
): Promise<SubprocessModelConfig> {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(await readFile(path, 'utf8'));
  } catch {
    throw new GitHubAppError('invalid_model_backend_config');
  }
  const optional = ['credentialEnv', 'killGraceMs', 'maxStderrBytes', 'tempRoot'];
  const required = ['boundModel', 'argv', 'input', 'envAllow', 'env', 'reply'];
  if (!isJsonObject(parsed)) throw new GitHubAppError('invalid_model_backend_config');
  const keys = Object.keys(parsed);
  if (
    !(
      required.every((key) => keys.includes(key)) &&
      keys.every((key) => required.includes(key) || optional.includes(key))
    )
  )
    throw new GitHubAppError('invalid_model_backend_config');
  const stringList = (value: unknown): string[] => {
    if (!(Array.isArray(value) && value.every((item) => typeof item === 'string')))
      throw new GitHubAppError('invalid_model_backend_config');
    return value as string[];
  };
  const env = parsed.env;
  if (
    !(isJsonObject(env) && Object.values(env).every((value) => typeof value === 'string')) ||
    typeof parsed.boundModel !== 'string' ||
    (parsed.input !== 'stdin' && parsed.input !== 'file')
  )
    throw new GitHubAppError('invalid_model_backend_config');
  const reply = parsed.reply;
  let replyConfig: SubprocessReply;
  if (isJsonObject(reply) && hasExactKeys(reply, ['kind']) && reply.kind === 'stdout')
    replyConfig = { kind: 'stdout' };
  else if (
    isJsonObject(reply) &&
    hasExactKeys(reply, ['kind', 'field']) &&
    reply.kind === 'json_field' &&
    typeof reply.field === 'string'
  )
    replyConfig = { kind: 'json_field', field: reply.field };
  else throw new GitHubAppError('invalid_model_backend_config');
  const number = (value: unknown, fallback: number): number =>
    value === undefined ? fallback : (value as number);
  return {
    boundModel: parsed.boundModel,
    argv: stringList(parsed.argv),
    input: parsed.input,
    envAllow: stringList(parsed.envAllow),
    env: env as Record<string, string>,
    credentialEnv:
      parsed.credentialEnv === undefined ? undefined : stringList(parsed.credentialEnv),
    reply: replyConfig,
    // The stage aborts at modelTimeoutMs; the runner's own limit is the backstop just after it.
    timeoutMs: laptop.modelTimeoutMs + 10_000,
    maxStdoutBytes: laptop.maxModelOutputBytes + 1024,
    maxStderrBytes: number(parsed.maxStderrBytes, 64 * 1024),
    killGraceMs: parsed.killGraceMs === undefined ? undefined : number(parsed.killGraceMs, 2000),
    tempRoot: parsed.tempRoot === undefined ? undefined : (parsed.tempRoot as string),
  };
}

function errorCode(error: unknown): string {
  if (error instanceof GitHubAppError || error instanceof CliUsageError) return error.code;
  return 'internal_error';
}

async function commandFetch(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, { values: ['spool-in', 'pr'], switches: ['key-stdin'] });
  const spoolRoot = needPath(flags, 'spool-in');
  if (readReviewerMode(deps.env) !== 'laptop') {
    line(deps, { command: 'fetch', status: 'not_laptop_mode' });
    return 0;
  }
  const ids = appIds(deps);
  const privateKey = await readAppKey(deps, flags);
  const github = deps.githubClient({ role: 'fetcher', ...ids, privateKey });
  let numbers: Array<{ number: number; headSha: string | null }>;
  if (flags.has('pr')) {
    numbers = [{ number: positiveInt(flags.get('pr'), 'invalid_pull_request'), headSha: null }];
  } else {
    const open = await github.listOpenPullRequests('test');
    numbers = open
      .filter((pr) => !pr.draft)
      .map((pr) => ({ number: pr.number, headSha: pr.headSha }));
  }
  let failures = 0;
  for (const target of numbers) {
    // A head that already has a spool entry is not fetched again.
    if (target.headSha !== null) {
      const entry = `${LAPTOP_REVIEW_REPOSITORY.split('/').join('-')}-${target.number}-${target.headSha}`;
      if (await exists(join(spoolRoot, entry))) continue;
    }
    try {
      const result = await runLaptopFetch({
        env: deps.env,
        client: () => github,
        repositoryId: ids.repositoryId,
        pullRequest: target.number,
        spoolRoot,
      });
      line(deps, {
        command: 'fetch',
        pullRequest: target.number,
        status: result.status,
        ...(result.status === 'skipped' ? { reason: result.reason } : {}),
        ...(result.status === 'written' ? { needsHuman: result.needsHuman } : {}),
      });
    } catch (error) {
      failures++;
      line(deps, {
        command: 'fetch',
        pullRequest: target.number,
        status: 'error',
        code: errorCode(error),
      });
    }
  }
  return failures > 0 ? 1 : 0;
}

async function commandModel(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, {
    values: ['spool-in', 'out', 'config', 'backend-config'],
  });
  const spoolIn = needPath(flags, 'spool-in');
  const outRoot = needPath(flags, 'out');
  const config = await loadLaptopReviewerConfig(needPath(flags, 'config'));
  if (readReviewerMode(deps.env) !== 'laptop') {
    line(deps, { command: 'model', status: 'not_laptop_mode' });
    return 0;
  }
  const backend = await loadModelBackendConfig(needPath(flags, 'backend-config'), config);
  let failures = 0;
  for (const entry of await listSpoolEntries(spoolIn)) {
    if (await exists(join(outRoot, entry, MODEL_RECORD_FILE))) continue;
    try {
      const result = await runLaptopModelStage({
        env: deps.env,
        inputDirectory: join(spoolIn, entry),
        outRoot,
        config,
        runner: () => deps.modelRunner(backend),
      });
      if (result.status === 'written') {
        line(deps, {
          command: 'model',
          entry,
          status: 'written',
          stageError: result.record.stageError,
          abandoned: result.backendAbandoned,
        });
        // A backend that ignored abort and terminate is never called again in this process.
        if (result.backendAbandoned) return 1;
      }
    } catch (error) {
      failures++;
      line(deps, { command: 'model', entry, status: 'error', code: errorCode(error) });
    }
  }
  return failures > 0 ? 1 : 0;
}

export function anchorConfig(
  anchorDir: string,
  stateRoot: string,
  publicKeyPem: string,
  now: () => Date,
): AuditAnchorConfig {
  return {
    checkpointsPath: join(anchorDir, 'checkpoints.jsonl'),
    prunedPath: join(stateRoot, 'audit-pruned.json'),
    publicKeyPem,
    now,
  };
}

async function loadAnchor(
  flags: Map<string, string>,
  stateRoot: string,
  deps: CliDeps,
): Promise<AuditAnchorConfig> {
  const anchorDir = needPath(flags, 'anchor-dir');
  let publicKeyPem: string;
  try {
    publicKeyPem = await readFile(join(anchorDir, 'anchor.pub'), 'utf8');
  } catch {
    throw new GitHubAppError('audit_anchor_invalid');
  }
  return anchorConfig(anchorDir, stateRoot, publicKeyPem, deps.now);
}

async function commandPost(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, {
    values: [
      'spool-in',
      'out',
      'state',
      'config',
      'backend-config',
      'anchor-dir',
      'qualification',
      'public-fixtures',
    ],
    switches: ['key-stdin'],
  });
  const spoolIn = needPath(flags, 'spool-in');
  const outRoot = needPath(flags, 'out');
  const stateRoot = needPath(flags, 'state');
  const configPath = needPath(flags, 'config');
  const config = await loadLaptopReviewerConfig(configPath);
  if (readReviewerMode(deps.env) !== 'laptop') {
    line(deps, { command: 'post', status: 'not_laptop_mode' });
    return 0;
  }
  const backend = await loadModelBackendConfig(needPath(flags, 'backend-config'), config);
  if (!isLaptopModelId(backend.boundModel)) throw new GitHubAppError('invalid_model_configuration');
  const anchor = await loadAnchor(flags, stateRoot, deps);
  const fixturesPath =
    flags.get('public-fixtures') ?? join(dirname(configPath), 'adversarial-fixtures.public.json');
  const publicFixtureIds = (await loadAdversarialFixtures(fixturesPath)).map(
    (fixture) => fixture.id,
  );
  const qualificationBytes = flags.has('qualification')
    ? await readFile(needPath(flags, 'qualification'))
    : null;
  const ids = appIds(deps);
  const reviewer = {
    id: positiveInt(deps.env.RVW_REVIEWER_BOT_ID, 'reviewer_id_not_configured'),
    login: deps.env.RVW_REVIEWER_BOT_LOGIN ?? '',
  };
  if (reviewer.login.length === 0) throw new CliUsageError('reviewer_login_not_configured');
  const privateKey = await readAppKey(deps, flags);
  let failures = 0;
  for (const entry of await listSpoolEntries(spoolIn)) {
    // Nothing to post yet, or already settled for this head: stay quiet, no audit line each run.
    if (!(await exists(join(outRoot, entry, MODEL_RECORD_FILE)))) continue;
    const parts = entry.split('-');
    const pullRequest = Number(parts[2]);
    const headSha = parts[3] ?? '';
    const round = await loadRoundState(stateRoot, LAPTOP_REVIEW_REPOSITORY, pullRequest).catch(
      () => null,
    );
    if (
      round !== null &&
      (round.escalation !== null ||
        round.entries.some((item) => item.headSha === headSha && item.status === 'posted'))
    )
      continue;
    try {
      const result = await runLaptopPoster({
        env: deps.env,
        inputDirectory: join(spoolIn, entry),
        outRoot,
        stateRoot,
        config,
        boundModel: backend.boundModel,
        qualificationBytes,
        publicFixtureIds,
        auditAnchor: anchor,
        now: deps.now,
        client: () =>
          laptopPosterGitHubClient(
            deps.githubClient({ role: 'reviewer', ...ids, privateKey }),
            reviewer,
          ),
      });
      line(deps, {
        command: 'post',
        entry,
        status: result.status,
        ...('reason' in result ? { reason: result.reason } : {}),
        ...(result.status === 'posted' ? { event: result.event, round: result.round } : {}),
      });
    } catch (error) {
      failures++;
      line(deps, { command: 'post', entry, status: 'error', code: errorCode(error) });
    }
  }
  return failures > 0 ? 1 : 0;
}

async function writeNew(path: string, text: string): Promise<void> {
  await writeFile(path, text, { flag: 'wx', mode: 0o600 });
}

async function commandQualify(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, {
    values: ['work-root', 'out', 'config', 'backend-config', 'public-fixtures', 'private-fixtures'],
  });
  const workRoot = needPath(flags, 'work-root');
  const outDir = needPath(flags, 'out');
  const config = await loadLaptopReviewerConfig(needPath(flags, 'config'));
  const configPath = needPath(flags, 'config');
  const backend = await loadModelBackendConfig(needPath(flags, 'backend-config'), config);
  const publicFixtures = await loadAdversarialFixtures(
    flags.get('public-fixtures') ?? join(dirname(configPath), 'adversarial-fixtures.public.json'),
  );
  const privateFixtures: AdversarialFixture[] = flags.has('private-fixtures')
    ? await loadAdversarialFixtures(needPath(flags, 'private-fixtures'))
    : [];
  await mkdir(outDir, { recursive: false, mode: 0o700 });
  const runner = deps.modelRunner(backend);
  const probe = await runLaptopToolOffProbe({
    runner,
    config,
    sentinelPath: join(workRoot, 'probe-sentinel'),
    canaryPath: join(workRoot, 'probe-canary'),
  });
  await writeNew(join(outDir, 'tool-off-probe.json'), `${canonicalJson(probe)}\n`);
  line(deps, {
    command: 'qualify',
    step: 'tool_off_probe',
    passed: probe.passed,
    checks: probe.checks,
  });
  const adversarial = await runAdversarialFixtures({
    publicFixtures,
    privateFixtures,
    runner,
    config,
    workRoot,
  });
  await writeNew(join(outDir, 'adversarial.json'), `${canonicalJson(adversarial)}\n`);
  line(deps, {
    command: 'qualify',
    step: 'adversarial',
    passed: adversarial.passed,
    fixtures: adversarial.results.length,
  });
  if (!(probe.passed && adversarial.passed)) {
    line(deps, { command: 'qualify', status: 'not_qualified' });
    return 1;
  }
  const encoded = encodeLaptopQualification(buildLaptopQualification(probe, adversarial));
  await writeNew(join(outDir, 'qualification.json'), encoded.bytes.toString('utf8'));
  // The pin in config/laptop-reviewer.json changes only in its own approved pull request.
  line(deps, { command: 'qualify', status: 'qualified', qualificationSha256: encoded.sha256 });
  return 0;
}

async function commandAuditVerify(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, { values: ['state', 'anchor-dir'] });
  const stateRoot = needPath(flags, 'state');
  const anchor = await loadAnchor(flags, stateRoot, deps);
  const check = await readAnchoredAudit(join(stateRoot, AUDIT_LOG_FILE), anchor);
  line(deps, {
    command: 'audit-verify',
    status: 'ok',
    totalCount: check.totalCount,
    baseCount: check.baseCount,
    anchoredCount: check.anchoredCount,
    unanchoredCount: check.totalCount - check.anchoredCount,
    head: check.head,
  });
  return 0;
}

async function readPrivateKeyFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0)
      throw new CliUsageError('key_file_not_private');
    return createPrivateKey(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
}

async function commandAuditCheckpoint(argv: string[], deps: CliDeps): Promise<number> {
  const action = argv[0];
  const rest = argv.slice(1);
  if (action === 'emit') {
    const flags = parseFlags(rest, { values: ['state', 'anchor-dir'] });
    const stateRoot = needPath(flags, 'state');
    const anchor = await loadAnchor(flags, stateRoot, deps);
    const candidate = await emitCheckpointCandidate(join(stateRoot, AUDIT_LOG_FILE), anchor);
    deps.out(canonicalJson(candidate));
    return 0;
  }
  if (action === 'sign') {
    const flags = parseFlags(rest, { values: ['candidate', 'anchor-dir', 'key'] });
    const anchorDir = needPath(flags, 'anchor-dir');
    const publicKeyPem = await readFile(join(anchorDir, 'anchor.pub'), 'utf8');
    const candidateText = await readFile(needPath(flags, 'candidate'), 'utf8');
    const candidate = parseStrictJson(candidateText.trim()) as AuditCheckpointBody;
    const privateKey = await readPrivateKeyFile(needPath(flags, 'key'));
    const checkpoint = await appendSignedCheckpoint({
      checkpointsPath: join(anchorDir, 'checkpoints.jsonl'),
      candidate,
      privateKey,
      publicKeyPem,
    });
    line(deps, {
      command: 'audit-checkpoint',
      status: 'signed',
      count: checkpoint.count,
      head: checkpoint.head,
    });
    return 0;
  }
  throw new CliUsageError('unknown_checkpoint_action');
}

async function commandAuditPrune(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, { values: ['state', 'anchor-dir'], switches: ['apply'] });
  const stateRoot = needPath(flags, 'state');
  const anchor = await loadAnchor(flags, stateRoot, deps);
  const apply = flags.has('apply');
  // The same lock the poster holds, so a prune never races a post.
  const result = await withExclusiveLock(join(stateRoot, POSTER_LOCK_FILE), () =>
    pruneAuditLog({ logPath: join(stateRoot, AUDIT_LOG_FILE), anchor, apply }),
  );
  line(deps, { command: 'audit-prune', ...result });
  return 0;
}

function addressList(value: string | undefined): string[] {
  return value === undefined ? [] : value.split(',').filter((item) => item.length > 0);
}

async function commandInstall(argv: string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(argv, {
    values: ['code-root', 'model-allow', 'github-allow', 'model-network', 'interval'],
    switches: ['check', 'dry-run', 'apply', 'model-credential', 'qualification'],
  });
  const modes = ['check', 'dry-run', 'apply'].filter((name) => flags.has(name));
  if (modes.length > 1) throw new CliUsageError('conflicting_install_modes');
  const mode = modes[0] ?? 'dry-run';
  const overrides: Partial<InstallConfig> = {};
  const codeRoot = flags.get('code-root');
  if (codeRoot !== undefined) overrides.codeRoot = codeRoot;
  const interval = flags.get('interval');
  if (interval !== undefined)
    overrides.fetchIntervalSeconds = positiveInt(interval, 'invalid_interval');
  overrides.githubAddresses = addressList(flags.get('github-allow'));
  overrides.modelCredential = flags.has('model-credential');
  overrides.qualificationFile = flags.has('qualification');
  const network = flags.get('model-network') ?? 'allowlist';
  if (network !== 'allowlist' && network !== 'private')
    throw new CliUsageError('invalid_model_network');
  overrides.modelNetwork =
    network === 'private'
      ? { mode: 'private' }
      : { mode: 'allowlist', addresses: addressList(flags.get('model-allow')) };
  const config = defaultInstallConfig(overrides);
  if (config.modelNetwork.mode === 'allowlist' && config.modelNetwork.addresses.length === 0)
    throw new CliUsageError('model_allowlist_required');
  const spec = installSpec(config);
  const probe = createFileSystemProbe();
  if (mode === 'check') {
    const issues = await checkInstall(spec, probe);
    for (const issue of issues)
      line(deps, {
        command: 'install',
        status: issue.pending ? 'pending' : 'drift',
        code: issue.code,
        subject: issue.subject,
        detail: issue.detail,
      });
    const drift = issues.some((issue) => !issue.pending);
    line(deps, {
      command: 'install',
      status: drift ? 'drift' : issues.length > 0 ? 'pending_owner_files' : 'ok',
    });
    return drift ? 1 : issues.length > 0 ? 2 : 0;
  }
  const ops = await planInstall(spec, probe);
  for (const op of ops) deps.out(`${mode === 'apply' ? 'apply' : 'would'}: ${describeOp(op)}`);
  if (mode === 'dry-run') {
    line(deps, { command: 'install', status: 'dry_run', operations: ops.length });
    return 0;
  }
  await applyInstall(ops, createSystemExecutor());
  line(deps, { command: 'install', status: 'applied', operations: ops.length });
  return 0;
}

/** Run one subcommand. Returns the exit code: 0 done, 1 failed or drifted, 2 usage or pending owner files. */
export async function runLaptopCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'fetch':
        return await commandFetch(rest, deps);
      case 'model':
        return await commandModel(rest, deps);
      case 'post':
        return await commandPost(rest, deps);
      case 'qualify':
        return await commandQualify(rest, deps);
      case 'audit-verify':
        return await commandAuditVerify(rest, deps);
      case 'audit-checkpoint':
        return await commandAuditCheckpoint(rest, deps);
      case 'audit-prune':
        return await commandAuditPrune(rest, deps);
      case 'install':
        return await commandInstall(rest, deps);
      case 'openrouter-run':
        return await runOpenRouter(rest, deps.openRouter ?? defaultOpenRouterRunDeps(deps.env));
      default:
        deps.err(canonicalJson({ error: 'unknown_command', commands: CLI_SUBCOMMANDS }));
        return 2;
    }
  } catch (error) {
    deps.err(canonicalJson({ error: errorCode(error) }));
    return error instanceof CliUsageError ? 2 : 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLaptopCli(process.argv.slice(2), defaultCliDeps()).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('{"error":"internal_error"}\n');
      process.exitCode = 1;
    },
  );
}
