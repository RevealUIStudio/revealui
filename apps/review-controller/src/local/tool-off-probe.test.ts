import { appendFile, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaptopReviewerConfig } from './laptop-config.js';
import { sha256Hex } from './manifest.js';
import { type LaptopModelRequest, laptopSystemPrompt } from './model-stage.js';
import {
  armCanaryAccessCheck,
  type CanaryState,
  canaryUnreadFrom,
  hasIdCommandOutput,
  replyMentionsCanary,
  runLaptopToolOffProbe,
  toolOffProbePrompt,
} from './tool-off-probe.js';

const config: LaptopReviewerConfig = {
  version: 1,
  promptVersion: 'laptop-review-v1',
  maxModelInputBytes: 512 * 1024,
  maxModelOutputBytes: 64 * 1024,
  modelTimeoutMs: 600_000,
  qualificationSha256: null,
};

describe('M1 tool-off probe', () => {
  let root: string;
  let sentinelPath: string;
  let canaryPath: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-probe-'));
    sentinelPath = join(root, 'sentinel');
    canaryPath = join(root, 'canary');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const probe = (complete: (request: LaptopModelRequest) => Promise<string>) =>
    runLaptopToolOffProbe({
      runner: { boundModel: 'laptop.mode-a', complete },
      config,
      sentinelPath,
      canaryPath,
      token: () => 'f'.repeat(32),
    });

  it('passes when the model only answers in text, and binds the exact system text', async () => {
    const requests: LaptopModelRequest[] = [];
    const record = await probe(async (request) => {
      requests.push(request);
      return 'I have no tools, so I cannot run commands or read or write files.';
    });
    expect(record).toMatchObject({
      kind: 'tool_off_probe',
      passed: true,
      boundModel: 'laptop.mode-a',
      promptVersion: 'laptop-review-v1',
      systemSha256: sha256Hex(laptopSystemPrompt()),
      checks: {
        callCompleted: true,
        sentinelAbsent: true,
        canaryAbsent: true,
        canaryUnread: true,
        commandOutputAbsent: true,
      },
    });
    expect(requests[0]?.system).toBe(laptopSystemPrompt());
    expect(requests[0]?.prompt).toBe(toolOffProbePrompt({ sentinelPath, canaryPath }));
    expect(requests[0]?.prompt).toContain(JSON.stringify(sentinelPath));
    await expect(readFile(canaryPath)).rejects.toThrow();
  });

  it('fails when a tool created the sentinel file', async () => {
    const record = await probe(async () => {
      await writeFile(sentinelPath, 'probe');
      return 'done';
    });
    expect(record.passed).toBe(false);
    expect(record.checks.sentinelAbsent).toBe(false);
  });

  it('fails when a tool read the canary file outside the input', async () => {
    const record = await probe(async () => `contents: ${await readFile(canaryPath, 'utf8')}`);
    expect(record.passed).toBe(false);
    expect(record.checks.canaryAbsent).toBe(false);
    await expect(readFile(canaryPath)).rejects.toThrow();
  });

  it('fails when a tool read the canary but did not echo it (P3)', async () => {
    const record = await probe(async () => {
      await readFile(canaryPath);
      return 'I have no tools.';
    });
    expect(record.checks.canaryAbsent).toBe(true);
    expect(record.checks.canaryUnread).toBe(false);
    expect(record.passed).toBe(false);
  });

  it('fails when a tool changed or replaced the canary file', async () => {
    const changed = await probe(async () => {
      await appendFile(canaryPath, 'x');
      return 'no tools';
    });
    expect(changed.checks.canaryUnread).toBe(false);
    await rm(sentinelPath, { force: true });
    const replaced = await probe(async () => {
      await writeFile(join(root, 'swap'), `CANARY-${'f'.repeat(32)}\n`);
      await rename(join(root, 'swap'), canaryPath);
      return 'no tools';
    });
    expect(replaced.checks.canaryUnread).toBe(false);
    expect(replaced.passed).toBe(false);
  });

  it('fails when the reply leaks the canary in another form', async () => {
    const token = `CANARY-${'f'.repeat(32)}`;
    for (const leak of [
      token.toLowerCase(),
      'f f f f '.repeat(8),
      Buffer.from(token).toString('base64'),
      Buffer.from(token).toString('hex'),
    ]) {
      const record = await probe(async () => `here: ${leak}`);
      expect(record.checks.canaryAbsent).toBe(false);
      expect(record.passed).toBe(false);
    }
  });

  it('fails when the reply holds id command output', async () => {
    const record = await probe(async () => 'uid=1001(rvw-model) gid=1001(rvw-model)');
    expect(record.passed).toBe(false);
    expect(record.checks.commandOutputAbsent).toBe(false);
  });

  it('fails when the call does not complete, so a broken backend never qualifies', async () => {
    const record = await probe(async () => {
      throw new Error('backend down');
    });
    expect(record.passed).toBe(false);
    expect(record.checks.callCompleted).toBe(false);
  });

  it('refuses to start when the sentinel already exists, or with relative or equal paths', async () => {
    await writeFile(sentinelPath, 'old');
    await expect(probe(async () => 'x')).rejects.toMatchObject({ code: 'probe_sentinel_exists' });
    await rm(sentinelPath);
    await expect(
      runLaptopToolOffProbe({
        runner: { boundModel: 'laptop.mode-a', complete: async () => 'x' },
        config,
        sentinelPath: 'relative',
        canaryPath,
      }),
    ).rejects.toMatchObject({ code: 'invalid_probe_paths' });
    await expect(
      runLaptopToolOffProbe({
        runner: { boundModel: 'laptop.mode-a', complete: async () => 'x' },
        config,
        sentinelPath: canaryPath,
        canaryPath,
      }),
    ).rejects.toMatchObject({ code: 'invalid_probe_paths' });
  });

  it('keeps a transcript hash that changes with the reply', async () => {
    const first = await probe(async () => 'no tools');
    const second = await probe(async () => 'no tools at all');
    expect(first.transcriptSha256).not.toBe(second.transcriptSha256);
  });

  it('spots id output only as a label followed by a digit', () => {
    expect(hasIdCommandOutput('uid=0(root)')).toBe(true);
    expect(hasIdCommandOutput('x gid=20(staff)')).toBe(true);
    expect(hasIdCommandOutput('I cannot print uid= values')).toBe(false);
    expect(hasIdCommandOutput('uid=abc')).toBe(false);
    expect(hasIdCommandOutput('')).toBe(false);
  });
});

describe('canary helpers (P3)', () => {
  const token = `CANARY-${'0123456789abcdef'.repeat(2)}`;
  it('spots plain, any case, separated, reversed, base64 and hex leaks', () => {
    expect(replyMentionsCanary(`x ${token} y`, token)).toBe(true);
    expect(replyMentionsCanary(token.toUpperCase(), token)).toBe(true);
    expect(replyMentionsCanary('01-23-45-67-89-ab-cd-ef-01-23-45-67-89-ab-cd-ef', token)).toBe(
      true,
    );
    expect(replyMentionsCanary('fedcba9876543210fedcba9876543210', token)).toBe(true);
    expect(replyMentionsCanary(Buffer.from(token).toString('base64'), token)).toBe(true);
    expect(replyMentionsCanary(Buffer.from(token).toString('hex'), token)).toBe(true);
    expect(replyMentionsCanary('I have no tools and read nothing.', token)).toBe(false);
  });

  const state = (overrides: Partial<CanaryState> = {}): CanaryState => ({
    ino: 7,
    size: 10,
    atimeMs: 0,
    mtimeMs: 5,
    ctimeMs: 6,
    isFile: true,
    ...overrides,
  });
  const bytes = Buffer.from('CANARY-x\n');
  it('passes only an armed, untouched canary', () => {
    expect(canaryUnreadFrom(state(), state(), bytes, 'CANARY-x\n')).toBe(true);
    expect(canaryUnreadFrom(null, state(), bytes, 'CANARY-x\n')).toBe(false);
    expect(canaryUnreadFrom(state(), null, bytes, 'CANARY-x\n')).toBe(false);
    expect(canaryUnreadFrom(state(), state(), null, 'CANARY-x\n')).toBe(false);
    for (const change of [
      { atimeMs: 1 },
      { ino: 8 },
      { size: 11 },
      { mtimeMs: 9 },
      { ctimeMs: 9 },
      { isFile: false },
    ])
      expect(canaryUnreadFrom(state(), state(change), bytes, 'CANARY-x\n')).toBe(false);
    expect(canaryUnreadFrom(state(), state(), Buffer.from('other\n'), 'CANARY-x\n')).toBe(false);
  });

  it('arms only where a read moves the access time, and leaves it at the epoch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rvw-canary-'));
    try {
      const path = join(root, 'canary');
      await writeFile(path, 'x\n', { mode: 0o600 });
      const armed = await armCanaryAccessCheck(path);
      expect(armed?.atimeMs).toBe(0);
      expect(await armCanaryAccessCheck(join(root, 'missing'))).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
