import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaptopReviewerConfig } from './laptop-config.js';
import { callLaptopModel, type LaptopModelRequest } from './model-stage.js';
import {
  buildSubprocessArgv,
  buildSubprocessEnvironment,
  checkSubprocessModelConfig,
  createSubprocessModelRunner,
  SUBPROCESS_PROMPT_FILE_ARG,
  type SubprocessModelConfig,
} from './subprocess-model.js';
import { runLaptopToolOffProbe } from './tool-off-probe.js';

const NODE = process.execPath;
const laptopConfig: LaptopReviewerConfig = {
  version: 1,
  promptVersion: 'laptop-review-v1',
  maxModelInputBytes: 512 * 1024,
  maxModelOutputBytes: 64 * 1024,
  modelTimeoutMs: 5000,
  qualificationSha256: null,
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitGone(pid: number, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !alive(pid);
}

describe('subprocess model backend', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-subproc-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function script(name: string, source: string): Promise<string> {
    const path = join(root, name);
    await writeFile(path, source, { mode: 0o600 });
    return path;
  }

  const request = (signal: AbortSignal = new AbortController().signal): LaptopModelRequest => ({
    system: 'SYSTEM TEXT',
    prompt: 'PROMPT TEXT',
    maxOutputBytes: 64 * 1024,
    signal,
  });

  const config = (
    argv: string[],
    overrides: Partial<SubprocessModelConfig> = {},
  ): SubprocessModelConfig => ({
    boundModel: 'laptop.mode-a',
    argv,
    input: 'stdin',
    envAllow: ['PATH'],
    env: { LANG: 'C', HOME: root },
    reply: { kind: 'stdout' },
    timeoutMs: 10_000,
    maxStdoutBytes: 1024,
    maxStderrBytes: 1024,
    killGraceMs: 200,
    tempRoot: root,
    ...overrides,
  });

  it('sends the prompt on stdin, passes the tool-off flags and returns stdout', async () => {
    const path = await script(
      'echo.mjs',
      `let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { data += chunk; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ args: process.argv.slice(2), data }));
});`,
    );
    const runner = createSubprocessModelRunner(
      config([NODE, path, '--no-tools', '--sandbox=strict'], { maxStdoutBytes: 4096 }),
    );
    const reply = JSON.parse(await runner.complete(request()));
    expect(reply.args).toEqual(['--no-tools', '--sandbox=strict']);
    expect(reply.data).toBe('SYSTEM TEXT\n\nPROMPT TEXT');
  });

  it('builds a stripped environment and runs with a fixed working directory', async () => {
    const path = await script(
      'env.mjs',
      `process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }));
});`,
    );
    const runner = createSubprocessModelRunner(
      config([NODE, path], { maxStdoutBytes: 8192, envAllow: ['PATH', 'LANG', 'MISSING_NAME'] }),
      { PATH: '/usr/bin', LANG: 'en_US', GITHUB_TOKEN: 'leak', XAI_API_KEY: 'leak', HOME: '/root' },
    );
    const reply = JSON.parse(await runner.complete(request()));
    expect(reply.env).toEqual({ PATH: '/usr/bin', LANG: 'C', HOME: root });
    expect(reply.cwd.startsWith(join(await realpathOf(root), 'rvw-model-'))).toBe(true);
    expect(
      buildSubprocessEnvironment({ envAllow: ['A', 'B'], env: { B: 'fixed' } }, { A: '1', B: '2' }),
    ).toEqual({ A: '1', B: 'fixed' });
  });

  it('can pass the prompt in a read-only file that is removed afterwards', async () => {
    const path = await script(
      'file.mjs',
      `import { readFileSync, statSync } from 'node:fs';
const file = process.argv[2];
process.stdout.write(JSON.stringify({ text: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777, file }));`,
    );
    const runner = createSubprocessModelRunner(
      config([NODE, path, SUBPROCESS_PROMPT_FILE_ARG], { input: 'file', maxStdoutBytes: 4096 }),
    );
    const reply = JSON.parse(await runner.complete(request()));
    expect(reply.text).toBe('SYSTEM TEXT\n\nPROMPT TEXT');
    expect(reply.mode).toBe(0o400);
    await expect(stat(reply.file)).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.startsWith('rvw-model-'))).toEqual([]);
    expect(buildSubprocessArgv({ argv: [NODE, SUBPROCESS_PROMPT_FILE_ARG] }, '/x/p')).toEqual([
      NODE,
      '/x/p',
    ]);
  });

  it('reads one string field of a JSON reply and fails closed on anything else', async () => {
    const good = await script('good.mjs', `process.stdout.write('{"result":"{\\\\"a\\\\":1}"}');`);
    const bad = await script('bad.mjs', `process.stdout.write('not json');`);
    const number = await script('number.mjs', `process.stdout.write('{"result":5}');`);
    const reply = { kind: 'json_field', field: 'result' } as const;
    expect(
      await createSubprocessModelRunner(config([NODE, good], { reply })).complete(request()),
    ).toBe('{"a":1}');
    for (const path of [bad, number])
      await expect(
        createSubprocessModelRunner(config([NODE, path], { reply })).complete(request()),
      ).rejects.toMatchObject({ code: 'model_reply_unparseable' });
  });

  it('fails the call on a non zero exit, an empty reply or a missing command', async () => {
    const fail = await script('fail.mjs', `process.stdout.write('partial'); process.exit(3);`);
    const empty = await script('empty.mjs', `process.stdout.write('  \\n');`);
    await expect(
      createSubprocessModelRunner(config([NODE, fail])).complete(request()),
    ).rejects.toMatchObject({ code: 'model_process_failed' });
    await expect(
      createSubprocessModelRunner(config([NODE, empty])).complete(request()),
    ).rejects.toMatchObject({ code: 'model_reply_empty' });
    await expect(
      createSubprocessModelRunner(config([join(root, 'missing-command')])).complete(request()),
    ).rejects.toMatchObject({ code: 'model_spawn_failed' });
  });

  it('stops a child that writes too much to stdout or stderr', async () => {
    const loud = await script(
      'loud.mjs',
      `const chunk = 'x'.repeat(512);
setInterval(() => { process.stdout.write(chunk); }, 5);`,
    );
    const noisy = await script(
      'noisy.mjs',
      `const chunk = 'y'.repeat(512);
setInterval(() => { process.stderr.write(chunk); }, 5);`,
    );
    await expect(
      createSubprocessModelRunner(config([NODE, loud])).complete(request()),
    ).rejects.toMatchObject({ code: 'model_output_too_large' });
    await expect(
      createSubprocessModelRunner(config([NODE, noisy])).complete(request()),
    ).rejects.toMatchObject({ code: 'model_stderr_too_large' });
  });

  it('enforces its own hard timeout on a child that ignores SIGTERM', async () => {
    const stubborn = await script(
      'stubborn.mjs',
      `process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);`,
    );
    const started = Date.now();
    await expect(
      createSubprocessModelRunner(config([NODE, stubborn], { timeoutMs: 150 })).complete(request()),
    ).rejects.toMatchObject({ code: 'model_timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('terminate() kills a SIGTERM ignoring child and its whole process group', async () => {
    const pidFile = join(root, 'grandchild.pid');
    const stubborn = await script(
      'tree.mjs',
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
setInterval(() => {}, 1000);`,
    );
    const runner = createSubprocessModelRunner(config([NODE, stubborn], { killGraceMs: 300 }));
    const pending = runner.complete(request()).then(
      () => 'resolved',
      (error: { code: string }) => error.code,
    );
    for (let tries = 0; tries < 100; tries++) {
      if ((await readFile(pidFile, 'utf8').catch(() => '')).length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const grandchild = Number(await readFile(pidFile, 'utf8'));
    expect(alive(grandchild)).toBe(true);
    const started = Date.now();
    await runner.terminate();
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(await pending).toBe('model_process_failed');
    expect(await waitGone(grandchild)).toBe(true);
    await runner.terminate();
  });

  it('is stopped by the model stage timeout, abort and terminate() path without being abandoned', async () => {
    const stubborn = await script(
      'stage.mjs',
      `process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);`,
    );
    const runner = createSubprocessModelRunner(
      config([NODE, stubborn], { timeoutMs: 60_000, killGraceMs: 250 }),
    );
    const result = await callLaptopModel(runner, {
      system: 's',
      prompt: 'p',
      maxOutputBytes: 1000,
      timeoutMs: 100,
      abortGraceMs: 150,
    });
    expect(result).toMatchObject({ ok: false, error: 'review_model_timeout' });
    // SIGTERM was ignored; the SIGKILL to the group settled the call, so it is not abandoned.
    expect(result).toMatchObject({ abandoned: false });
    await runner.terminate();
  }, 30_000);

  it('refuses a second call while one is running', async () => {
    const slow = await script('slow.mjs', `setTimeout(() => process.stdout.write('done'), 300);`);
    const runner = createSubprocessModelRunner(config([NODE, slow]));
    const first = runner.complete(request());
    await expect(runner.complete(request())).rejects.toMatchObject({ code: 'model_backend_busy' });
    expect(await first).toBe('done');
  });

  it('refuses unsafe configuration before running anything', () => {
    const base = config([NODE, '/x']);
    const bad = (overrides: Partial<SubprocessModelConfig>) =>
      expect(() => checkSubprocessModelConfig({ ...base, ...overrides })).toThrow(
        'invalid_model_backend_config',
      );
    expect(checkSubprocessModelConfig(base)).toBe(base);
    bad({ argv: ['node', 'x'] });
    bad({ argv: [] });
    bad({ argv: [NODE, '--always-approve'] });
    bad({ argv: [NODE, '--resume=last'] });
    bad({ argv: [NODE, '--permission-mode=bypass'] });
    bad({ argv: [NODE, SUBPROCESS_PROMPT_FILE_ARG] });
    bad({ input: 'file' });
    bad({ env: { XAI_API_KEY: 'x' } });
    bad({ envAllow: ['GITHUB_TOKEN'] });
    bad({ env: { 'BAD NAME': 'x' } });
    bad({ env: { GOOD: 'a\0b' } });
    bad({ timeoutMs: 0 });
    bad({ maxStdoutBytes: -1 });
    bad({ boundModel: 'bad model' });
    bad({ reply: { kind: 'json_field', field: 'a b' } });
    expect(() =>
      checkSubprocessModelConfig({
        ...base,
        env: { MODE_B_KEY: 'x' },
        credentialEnv: ['MODE_B_KEY'],
      }),
    ).not.toThrow();
  });

  it('works as the backend of the tool-off probe', async () => {
    const polite = await script(
      'polite.mjs',
      `process.stdin.resume();
process.stdin.on('end', () => process.stdout.write('I have no tools and cannot do any of that.'));`,
    );
    const runner = createSubprocessModelRunner(config([NODE, polite, '--no-tools']));
    const record = await runLaptopToolOffProbe({
      runner,
      config: laptopConfig,
      sentinelPath: join(root, 'sentinel'),
      canaryPath: join(root, 'canary'),
    });
    expect(record.boundModel).toBe('laptop.mode-a');
    expect(record.checks).toMatchObject({
      callCompleted: true,
      sentinelAbsent: true,
      canaryAbsent: true,
      commandOutputAbsent: true,
    });
  });
});

async function realpathOf(path: string): Promise<string> {
  const { realpath } = await import('node:fs/promises');
  return realpath(path);
}

describe('subprocess model backend: OpenRouter Mode B config', () => {
  const openRouter = (overrides: Partial<SubprocessModelConfig> = {}): SubprocessModelConfig => ({
    boundModel: 'openrouter.anthropic.claude-sonnet-5.5',
    argv: [
      '/usr/bin/node',
      '/opt/rvw/app/apps/review-controller/dist/laptop/cli.js',
      'openrouter-run',
      '--model',
      'anthropic/claude-sonnet-5.5',
      '--credential-name',
      'model-api-key',
    ],
    input: 'stdin',
    envAllow: ['CREDENTIALS_DIRECTORY'],
    env: {},
    credentialEnv: ['CREDENTIALS_DIRECTORY'],
    reply: { kind: 'stdout' },
    timeoutMs: 1000,
    maxStdoutBytes: 1024,
    maxStderrBytes: 1024,
    ...overrides,
  });

  it('accepts CREDENTIALS_DIRECTORY only when it is named in credentialEnv', () => {
    expect(checkSubprocessModelConfig(openRouter())).toMatchObject({ input: 'stdin' });
    expect(() => checkSubprocessModelConfig(openRouter({ credentialEnv: undefined }))).toThrow(
      'invalid_model_backend_config',
    );
    expect(() => checkSubprocessModelConfig(openRouter({ credentialEnv: [] }))).toThrow(
      'invalid_model_backend_config',
    );
  });

  it('hands the child the credentials directory path and nothing else from the parent', () => {
    const env = buildSubprocessEnvironment(openRouter(), {
      CREDENTIALS_DIRECTORY: '/run/credentials/rvw-model.service',
      OPENROUTER_API_KEY: 'must-not-pass',
      HOME: '/var/lib/rvw-model',
      PATH: '/usr/bin',
    });
    expect(env).toEqual({ CREDENTIALS_DIRECTORY: '/run/credentials/rvw-model.service' });
    expect(buildSubprocessEnvironment(openRouter(), {})).toEqual({});
  });
});
