import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubAppClient } from '../github-app.js';
import { AUDIT_GENESIS, encodeAuditLine, type LaptopAuditFields } from './audit-log.js';
import { type CliDeps, loadModelBackendConfig, parseFlags, runLaptopCli } from './cli.js';
import {
  LAPTOP_MANIFEST_VERSION,
  type LaptopManifestFile,
  type LaptopReviewManifest,
  sha256Hex,
} from './manifest.js';
import { MODEL_RECORD_FILE } from './model-stage.js';
import { writeLaptopReviewInput } from './spool.js';
import type { SubprocessModelConfig } from './subprocess-model.js';

const HEAD = '1'.repeat(40);
const LAPTOP_ENV = { REVEALFLEET_REVIEWER_MODE: 'laptop' };
const BACKEND = {
  boundModel: 'laptop.mode-a',
  argv: ['/usr/bin/true'],
  input: 'stdin',
  envAllow: [],
  env: {},
  reply: { kind: 'stdout' },
};

interface Harness {
  deps: CliDeps;
  out: string[];
  err: string[];
  runnerConfigs: SubprocessModelConfig[];
  clients: unknown[];
}

describe('laptop cli', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-cli-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function harness(
    env: Record<string, string | undefined>,
    github: unknown = {},
    reply = '',
  ): Harness {
    const h: Harness = {
      out: [],
      err: [],
      runnerConfigs: [],
      clients: [],
      deps: undefined as unknown as CliDeps,
    };
    h.deps = {
      env,
      now: () => new Date('2026-12-11T12:00:00.000Z'),
      out: (value) => h.out.push(value),
      err: (value) => h.err.push(value),
      readStdin: async () => 'stdin-key',
      githubClient: (input) => {
        h.clients.push(input);
        return github as GitHubAppClient;
      },
      modelRunner: (config) => {
        h.runnerConfigs.push(config);
        return { boundModel: 'laptop.mode-a', complete: async () => reply };
      },
    };
    return h;
  }

  async function writeConfigs() {
    const config = join(root, 'laptop-reviewer.json');
    await writeFile(
      config,
      await readFile(new URL('../../config/laptop-reviewer.json', import.meta.url)),
    );
    await writeFile(
      join(root, 'adversarial-fixtures.public.json'),
      await readFile(new URL('../../config/adversarial-fixtures.public.json', import.meta.url)),
    );
    const backend = join(root, 'model-backend.json');
    await writeFile(backend, JSON.stringify(BACKEND));
    return { config, backend };
  }

  function manifest(): {
    manifest: LaptopReviewManifest;
    content: Array<{ sha256: string; text: string }>;
  } {
    const text = 'export const a = 1;\n';
    const file: LaptopManifestFile = {
      path: 'src/a.ts',
      status: 'added',
      additions: 1,
      deletions: 0,
      head: {
        mode: '100644',
        type: 'blob',
        gitSha: '3'.repeat(40),
        size: Buffer.byteLength(text),
        sha256: sha256Hex(text),
        binary: false,
      },
    };
    return {
      manifest: {
        version: LAPTOP_MANIFEST_VERSION,
        repository: 'RevealUIStudio/revealui',
        repositoryId: 1,
        pullRequest: 42,
        baseRef: 'test',
        baseSha: '2'.repeat(40),
        baseTreeSha: '4'.repeat(40),
        headSha: HEAD,
        headTreeSha: '5'.repeat(40),
        changedFileManifestSha256: '6'.repeat(64),
        securityPathsSha256: '7'.repeat(64),
        files: [file],
        prechecks: { needsHuman: false, hits: [] },
      },
      content: [{ sha256: sha256Hex(text), text }],
    };
  }

  describe('flag parsing', () => {
    it('accepts known flags once and rejects everything else', () => {
      const spec = { values: ['a', 'b'], switches: ['s'] };
      expect(parseFlags(['--a', 'x', '--s'], spec)).toEqual(
        new Map([
          ['a', 'x'],
          ['s', 'true'],
        ]),
      );
      expect(() => parseFlags(['--a', 'x', '--a', 'y'], spec)).toThrow('duplicate_flag');
      expect(() => parseFlags(['--c', 'x'], spec)).toThrow('unknown_flag');
      expect(() => parseFlags(['--a'], spec)).toThrow('missing_flag_value');
      expect(() => parseFlags(['--a', '--b'], spec)).toThrow('missing_flag_value');
      expect(() => parseFlags(['loose'], spec)).toThrow('unexpected_argument');
    });
  });

  it('rejects an unknown command and prints codes only', async () => {
    const h = harness({});
    await expect(runLaptopCli(['bogus'], h.deps)).resolves.toBe(2);
    expect(h.err.join('')).toContain('unknown_command');
    await expect(runLaptopCli([], h.deps)).resolves.toBe(2);
  });

  it('does nothing outside laptop mode and never builds a client or reads a key', async () => {
    const { config, backend } = await writeConfigs();
    for (const env of [{}, { REVEALFLEET_REVIEWER_MODE: 'off' }]) {
      const h = harness(env);
      expect(await runLaptopCli(['fetch', '--spool-in', join(root, 'in')], h.deps)).toBe(0);
      expect(h.out.join('')).toContain('not_laptop_mode');
      const model = harness(env);
      expect(
        await runLaptopCli(
          [
            'model',
            '--spool-in',
            join(root, 'in'),
            '--out',
            join(root, 'out'),
            '--config',
            config,
            '--backend-config',
            backend,
          ],
          model.deps,
        ),
      ).toBe(0);
      expect(model.out.join('')).toContain('not_laptop_mode');
      expect(model.runnerConfigs).toHaveLength(0);
      expect(h.clients).toHaveLength(0);
    }
  });

  describe('fetch', () => {
    it('sweeps open non draft pull requests with a read only client and skips settled heads', async () => {
      const credentials = join(root, 'creds');
      await mkdir(credentials);
      await writeFile(join(credentials, 'app-key'), 'pem-text');
      const spool = join(root, 'in');
      await mkdir(spool);
      await mkdir(join(spool, `RevealUIStudio-revealui-7-${HEAD}`));
      const getPullRequest = vi.fn(async () => ({
        number: 5,
        state: 'closed',
        draft: false,
        head: {},
        base: {},
      }));
      const github = {
        listOpenPullRequests: vi.fn(async () => [
          { number: 5, draft: false, headSha: HEAD },
          { number: 6, draft: true, headSha: HEAD },
          { number: 7, draft: false, headSha: HEAD },
        ]),
        getPullRequest,
      };
      const h = harness(
        {
          ...LAPTOP_ENV,
          CREDENTIALS_DIRECTORY: credentials,
          RVW_APP_ID: '11',
          RVW_INSTALLATION_ID: '22',
          RVW_REPOSITORY_ID: '1',
        },
        github,
      );
      expect(await runLaptopCli(['fetch', '--spool-in', spool], h.deps)).toBe(0);
      expect(h.clients).toEqual([
        { role: 'fetcher', appId: 11, installationId: 22, repositoryId: 1, privateKey: 'pem-text' },
      ]);
      expect(getPullRequest).toHaveBeenCalledTimes(1);
      expect(getPullRequest).toHaveBeenCalledWith(5);
      expect(JSON.parse(h.out[0] ?? '{}')).toMatchObject({
        command: 'fetch',
        pullRequest: 5,
        status: 'skipped',
        reason: 'not_open',
      });
    });

    it('fails closed with a code when the credential or ids are missing', async () => {
      const h = harness({ ...LAPTOP_ENV });
      expect(await runLaptopCli(['fetch', '--spool-in', join(root, 'in')], h.deps)).toBe(2);
      expect(h.err.join('')).toContain('app_id_not_configured');
      const stdinOnly = harness({
        ...LAPTOP_ENV,
        RVW_APP_ID: '1',
        RVW_INSTALLATION_ID: '2',
        RVW_REPOSITORY_ID: '3',
      });
      expect(await runLaptopCli(['fetch', '--spool-in', join(root, 'in')], stdinOnly.deps)).toBe(2);
      expect(stdinOnly.err.join('')).toContain('credential_not_provided');
    });

    it('reads the key from stdin on request and refuses a relative path', async () => {
      const github = { listOpenPullRequests: vi.fn(async () => []) };
      const h = harness(
        { ...LAPTOP_ENV, RVW_APP_ID: '1', RVW_INSTALLATION_ID: '2', RVW_REPOSITORY_ID: '3' },
        github,
      );
      expect(
        await runLaptopCli(['fetch', '--spool-in', join(root, 'in'), '--key-stdin'], h.deps),
      ).toBe(0);
      expect(h.clients).toMatchObject([{ privateKey: 'stdin-key' }]);
      expect(
        await runLaptopCli(['fetch', '--spool-in', 'in'], harness({ ...LAPTOP_ENV }).deps),
      ).toBe(2);
    });
  });

  describe('model', () => {
    it('loads the pinned backend file strictly', async () => {
      const { config: configPath, backend } = await writeConfigs();
      const { loadLaptopReviewerConfig } = await import('./laptop-config.js');
      const config = await loadLaptopReviewerConfig(configPath);
      const loaded = await loadModelBackendConfig(backend, config);
      expect(loaded).toMatchObject({
        boundModel: 'laptop.mode-a',
        argv: ['/usr/bin/true'],
        input: 'stdin',
        reply: { kind: 'stdout' },
        timeoutMs: config.modelTimeoutMs + 10_000,
      });
      await writeFile(backend, JSON.stringify({ ...BACKEND, extra: 1 }));
      await expect(loadModelBackendConfig(backend, config)).rejects.toMatchObject({
        code: 'invalid_model_backend_config',
      });
      await writeFile(backend, '{"boundModel":"laptop.mode-a"');
      await expect(loadModelBackendConfig(backend, config)).rejects.toMatchObject({
        code: 'invalid_model_backend_config',
      });
    });

    it('writes one record per spool entry and leaves settled entries alone', async () => {
      const { config, backend } = await writeConfigs();
      const spool = join(root, 'in');
      const outRoot = join(root, 'out');
      await mkdir(spool);
      await mkdir(outRoot);
      const written = await writeLaptopReviewInput(spool, manifest());
      const h = harness(LAPTOP_ENV, {}, 'not a verdict');
      const argv = [
        'model',
        '--spool-in',
        spool,
        '--out',
        outRoot,
        '--config',
        config,
        '--backend-config',
        backend,
      ];
      expect(await runLaptopCli(argv, h.deps)).toBe(0);
      expect(h.runnerConfigs).toHaveLength(1);
      const first = JSON.parse(h.out[0] ?? '{}') as Record<string, unknown>;
      expect(first).toMatchObject({ command: 'model', status: 'written', abandoned: false });
      expect(await readdir(join(outRoot, basename(written.directory)))).toContain(
        MODEL_RECORD_FILE,
      );
      expect(await runLaptopCli(argv, h.deps)).toBe(0);
      expect(h.runnerConfigs).toHaveLength(1);
      expect(h.out).toHaveLength(1);
    });
  });

  describe('post', () => {
    it('wires config, backend, anchor and the reviewer client, and stays quiet with nothing to post', async () => {
      const { config, backend } = await writeConfigs();
      const state = join(root, 'state');
      const anchorDir = join(root, 'anchor');
      const spool = join(root, 'in');
      const outRoot = join(root, 'out');
      for (const dir of [state, anchorDir, spool, outRoot]) await mkdir(dir);
      const pair = generateKeyPairSync('ed25519');
      await writeFile(
        join(anchorDir, 'anchor.pub'),
        pair.publicKey.export({ type: 'spki', format: 'pem' }),
      );
      await writeLaptopReviewInput(spool, manifest());
      const h = harness({
        ...LAPTOP_ENV,
        RVW_APP_ID: '1',
        RVW_INSTALLATION_ID: '2',
        RVW_REPOSITORY_ID: '1',
        RVW_REVIEWER_BOT_ID: '90211',
        RVW_REVIEWER_BOT_LOGIN: 'reviewer-bot[bot]',
        CREDENTIALS_DIRECTORY: root,
      });
      await writeFile(join(root, 'app-key'), 'pem');
      const argv = [
        'post',
        '--spool-in',
        spool,
        '--out',
        outRoot,
        '--state',
        state,
        '--config',
        config,
        '--backend-config',
        backend,
        '--anchor-dir',
        anchorDir,
      ];
      expect(await runLaptopCli(argv, h.deps)).toBe(0);
      // No model record yet, so nothing is posted and nothing is logged.
      expect(h.out).toEqual([]);
      const missingBot = harness({
        ...LAPTOP_ENV,
        RVW_APP_ID: '1',
        RVW_INSTALLATION_ID: '2',
        RVW_REPOSITORY_ID: '1',
      });
      expect(await runLaptopCli(argv, missingBot.deps)).toBe(2);
      expect(missingBot.err.join('')).toContain('reviewer_id_not_configured');
    });
  });

  describe('audit commands', () => {
    const fields = (pullRequest: number, time: string): LaptopAuditFields => ({
      version: 1,
      time,
      repository: 'RevealUIStudio/revealui',
      pullRequest,
      headSha: HEAD,
      baseSha: '2'.repeat(40),
      manifestSha256: '3'.repeat(64),
      model: 'laptop.mode-a',
      promptVersion: 'laptop-review-v1',
      bodyVersion: 1,
      verdict: 'APPROVE',
      event: 'COMMENT',
      qualified: false,
      findingCount: 0,
      rules: [],
      codes: [],
      round: 0,
      reviewId: 7,
      outcome: 'posted',
      reason: null,
    });

    it('emits, signs, verifies and prunes through the owner flow', async () => {
      const state = join(root, 'state');
      const anchorDir = join(root, 'anchor');
      await mkdir(state);
      await mkdir(anchorDir);
      const pair = generateKeyPairSync('ed25519');
      const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      await writeFile(join(anchorDir, 'anchor.pub'), publicPem);
      const keyFile = join(root, 'owner.key');
      await writeFile(keyFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
        mode: 0o600,
      });
      let prev = AUDIT_GENESIS;
      let text = '';
      for (const [index, time] of [
        '2026-08-01T00:00:00.000Z',
        '2026-12-10T00:00:00.000Z',
      ].entries()) {
        const encoded = encodeAuditLine(prev, fields(index + 1, time));
        text += encoded.line;
        prev = encoded.hash;
      }
      await chmod(state, 0o700);
      await writeFile(join(state, 'audit.jsonl'), text, { mode: 0o600 });

      const h = harness({});
      const base = ['--state', state, '--anchor-dir', anchorDir];
      expect(
        await runLaptopCli(['audit-checkpoint', 'emit', ...base], h.deps),
        h.err.join(''),
      ).toBe(0);
      const candidatePath = join(root, 'candidate.json');
      await writeFile(candidatePath, h.out[0] ?? '');
      expect(JSON.parse(h.out[0] ?? '{}')).toMatchObject({ count: 2 });
      expect(
        await runLaptopCli(
          [
            'audit-checkpoint',
            'sign',
            '--candidate',
            candidatePath,
            '--anchor-dir',
            anchorDir,
            '--key',
            keyFile,
          ],
          h.deps,
        ),
      ).toBe(0);
      expect(JSON.parse(h.out.at(-1) ?? '{}')).toMatchObject({ status: 'signed', count: 2 });
      expect(await runLaptopCli(['audit-verify', ...base], h.deps)).toBe(0);
      expect(JSON.parse(h.out.at(-1) ?? '{}')).toMatchObject({
        status: 'ok',
        totalCount: 2,
        anchoredCount: 2,
        unanchoredCount: 0,
      });
      // The checkpoint was signed just now, so nothing is old enough to prune.
      expect(await runLaptopCli(['audit-prune', ...base], h.deps)).toBe(0);
      expect(JSON.parse(h.out.at(-1) ?? '{}')).toMatchObject({ status: 'nothing_to_prune' });
    });

    it('refuses an owner key file that others can read', async () => {
      const anchorDir = join(root, 'anchor');
      await mkdir(anchorDir);
      const pair = generateKeyPairSync('ed25519');
      await writeFile(
        join(anchorDir, 'anchor.pub'),
        pair.publicKey.export({ type: 'spki', format: 'pem' }),
      );
      const keyFile = join(root, 'owner.key');
      await writeFile(keyFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
      await chmod(keyFile, 0o644);
      await writeFile(join(root, 'candidate.json'), '{}');
      const h = harness({});
      expect(
        await runLaptopCli(
          [
            'audit-checkpoint',
            'sign',
            '--candidate',
            join(root, 'candidate.json'),
            '--anchor-dir',
            anchorDir,
            '--key',
            keyFile,
          ],
          h.deps,
        ),
      ).toBe(2);
      expect(h.err.join('')).toContain('key_file_not_private');
    });

    it('fails verification closed when the anchor is missing', async () => {
      const state = join(root, 'state');
      await mkdir(state);
      const h = harness({});
      expect(
        await runLaptopCli(
          ['audit-verify', '--state', state, '--anchor-dir', join(root, 'none')],
          h.deps,
        ),
      ).toBe(1);
      expect(h.err.join('')).toContain('audit_anchor_invalid');
    });
  });

  describe('qualify', () => {
    it('runs the tool-off probe and the fixtures, and only reports a pin it did not write', async () => {
      const { config, backend } = await writeConfigs();
      const configBefore = await readFile(config);
      const workRoot = join(root, 'work');
      await mkdir(workRoot);
      const h = harness({}, {}, 'not a verdict');
      const code = await runLaptopCli(
        [
          'qualify',
          '--work-root',
          workRoot,
          '--out',
          join(root, 'q'),
          '--config',
          config,
          '--backend-config',
          backend,
        ],
        h.deps,
      );
      // Eight public fixtures are fewer than the sixteen a qualification needs.
      expect(code).toBe(1);
      expect(JSON.parse(h.out.at(-1) ?? '{}')).toMatchObject({ status: 'not_qualified' });
      expect((await readdir(join(root, 'q'))).sort()).toEqual([
        'adversarial.json',
        'tool-off-probe.json',
      ]);
      // qualify reports a pin; it never writes one into the config file.
      expect(await readFile(config)).toEqual(configBefore);
    });
  });

  describe('install', () => {
    it('plans without touching the host and refuses unsafe or conflicting flags', async () => {
      const h = harness({});
      expect(
        await runLaptopCli(['install', '--dry-run', '--model-network', 'private'], h.deps),
      ).toBe(0);
      expect(JSON.parse(h.out.at(-1) ?? '{}')).toMatchObject({
        command: 'install',
        status: 'dry_run',
      });
      expect(h.out.some((value) => value.startsWith('would: '))).toBe(true);
      expect(await runLaptopCli(['install', '--check', '--dry-run'], harness({}).deps)).toBe(2);
      const noAllow = harness({});
      expect(await runLaptopCli(['install', '--dry-run'], noAllow.deps)).toBe(2);
      expect(noAllow.err.join('')).toContain('model_allowlist_required');
      expect(
        await runLaptopCli(['install', '--dry-run', '--model-network', 'open'], harness({}).deps),
      ).toBe(2);
    });

    it('reports drift as a failure and pending owner files separately', async () => {
      const h = harness({});
      const code = await runLaptopCli(
        ['install', '--check', '--model-network', 'private', '--code-root', join(root, 'code')],
        h.deps,
      );
      expect([1, 2]).toContain(code);
      expect(JSON.parse(h.out.at(-1) ?? '{}')).toMatchObject({ command: 'install' });
    });
  });
  describe('openrouter-run', () => {
    it('is a listed subcommand and fails closed with a code when the credential is missing', async () => {
      const h = harness({});
      await runLaptopCli(['bogus'], h.deps);
      expect(h.err.join('')).toContain('openrouter-run');
      const out: string[] = [];
      const err: string[] = [];
      let fetched = 0;
      h.deps.openRouter = {
        env: {},
        readInput: async () => Buffer.from('SYSTEM\n\nPROMPT'),
        readCredential: async () => Buffer.from('k'),
        fetchImpl: async () => {
          fetched++;
          return new Response('{}');
        },
        writeOut: (text) => out.push(text),
        writeErr: (text) => err.push(text),
      };
      const argv = [
        'openrouter-run',
        '--model',
        'anthropic/claude-sonnet-5.5',
        '--credential-name',
        'model-api-key',
      ];
      expect(await runLaptopCli(argv, h.deps)).toBe(1);
      expect(JSON.parse(err[0] ?? '{}')).toEqual({
        command: 'openrouter-run',
        error: 'credential_not_provided',
      });
      expect(out).toEqual([]);
      expect(fetched).toBe(0);
      expect(await runLaptopCli(['openrouter-run', '--model', 'x/y'], h.deps)).toBe(2);
    });

    it('loads the sample OpenRouter backend file as is', async () => {
      const { config: configPath, backend } = await writeConfigs();
      const { loadLaptopReviewerConfig } = await import('./laptop-config.js');
      const config = await loadLaptopReviewerConfig(configPath);
      const sample = {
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
      };
      await writeFile(backend, JSON.stringify(sample));
      const loaded = await loadModelBackendConfig(backend, config);
      const { checkSubprocessModelConfig } = await import('./subprocess-model.js');
      expect(checkSubprocessModelConfig(loaded)).toMatchObject({
        boundModel: sample.boundModel,
        argv: sample.argv,
        credentialEnv: ['CREDENTIALS_DIRECTORY'],
      });
    });
  });

  describe('install with the model credential', () => {
    it('adds the model API key to the owner files only with --model-credential', async () => {
      const keyPath = '/etc/rvw/credentials/model-api-key';
      const subjects = async (extra: string[]) => {
        const h = harness({});
        await runLaptopCli(
          [
            'install',
            '--check',
            '--model-network',
            'private',
            '--code-root',
            join(root, 'code'),
            ...extra,
          ],
          h.deps,
        );
        return h.out.map((value) => (JSON.parse(value) as { subject?: string }).subject);
      };
      expect(await subjects([])).not.toContain(keyPath);
      expect(await subjects(['--model-credential'])).toContain(keyPath);
      const h = harness({});
      expect(
        await runLaptopCli(
          ['install', '--dry-run', '--model-allow', '203.0.113.7', '--model-credential'],
          h.deps,
        ),
      ).toBe(0);
    });
  });

  describe('install with the qualification record', () => {
    it('adds the qualification record to the owner files only with install --qualification', async () => {
      const qualificationPath = '/etc/rvw/qualification.json';
      const subjects = async (extra: string[]) => {
        const h = harness({});
        await runLaptopCli(
          [
            'install',
            '--check',
            '--model-network',
            'private',
            '--code-root',
            join(root, 'code'),
            ...extra,
          ],
          h.deps,
        );
        return h.out.map((value) => (JSON.parse(value) as { subject?: string }).subject);
      };
      expect(await subjects([])).not.toContain(qualificationPath);
      expect(await subjects(['--qualification'])).toContain(qualificationPath);
      expect(await subjects(['--model-credential', '--qualification'])).toContain(
        qualificationPath,
      );
      const h = harness({});
      expect(
        await runLaptopCli(
          [
            'install',
            '--dry-run',
            '--model-allow',
            '203.0.113.7',
            '--model-credential',
            '--qualification',
          ],
          h.deps,
        ),
      ).toBe(0);
      const bad = harness({});
      expect(
        await runLaptopCli(['install', '--dry-run', '--qualification', '/etc/rvw/x'], bad.deps),
      ).toBe(2);
    });
  });
});
