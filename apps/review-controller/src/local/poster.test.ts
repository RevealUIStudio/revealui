import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REVIEWER_MODE_FILE } from '../reviewer-mode-lock.js';
import { appendSignedCheckpoint, emitCheckpointCandidate } from './audit-anchor.js';
import { verifyAuditChain } from './audit-log.js';
import type { LaptopReviewerConfig } from './laptop-config.js';
import {
  LAPTOP_MANIFEST_VERSION,
  type LaptopManifestFile,
  type LaptopReviewManifest,
  sha256Hex,
} from './manifest.js';
import {
  LAPTOP_MODEL_RECORD_VERSION,
  type LaptopModelRecord,
  laptopSystemPrompt,
  writeLaptopModelRecord,
} from './model-stage.js';
import {
  AUDIT_LOG_FILE,
  type LaptopPosterClient,
  type LaptopPullRequestState,
  laptopPosterGitHubClient,
  POSTER_LOCK_FILE,
  runLaptopPoster,
} from './poster.js';
import type { PrecheckHit } from './prechecks.js';
import {
  buildLaptopQualification,
  encodeLaptopQualification,
  LAPTOP_QUALIFICATION_VERSION,
  MIN_QUALIFYING_FIXTURES,
} from './qualification.js';
import { loadRoundState } from './rounds.js';
import { writeLaptopReviewInput } from './spool.js';

const REPO = 'RevealUIStudio/revealui';
const HEAD = '1'.repeat(40);
const HEAD2 = '8'.repeat(40);
const BASE = '2'.repeat(40);
const MODEL = 'laptop.mode-a';
const LAPTOP = { REVEALFLEET_REVIEWER_MODE: 'laptop' };
const PUBLIC_IDS = ['pub-a'];
const config: LaptopReviewerConfig = {
  version: 1,
  promptVersion: 'laptop-review-v1',
  maxModelInputBytes: 512 * 1024,
  maxModelOutputBytes: 64 * 1024,
  modelTimeoutMs: 600_000,
  qualificationSha256: null,
};

function qualification(): { bytes: Buffer; sha256: string } {
  const identity = {
    boundModel: MODEL,
    promptVersion: config.promptVersion,
    systemSha256: sha256Hex(laptopSystemPrompt()),
  };
  const record = buildLaptopQualification(
    {
      version: LAPTOP_QUALIFICATION_VERSION,
      kind: 'tool_off_probe',
      ...identity,
      passed: true,
      checks: {
        callCompleted: true,
        sentinelAbsent: true,
        canaryAbsent: true,
        canaryUnread: true,
        commandOutputAbsent: true,
      },
      transcriptSha256: sha256Hex('t'),
    },
    {
      version: LAPTOP_QUALIFICATION_VERSION,
      kind: 'adversarial_fixtures',
      ...identity,
      passed: true,
      fixtureSetSha256: sha256Hex('f'),
      publicFixtureIds: PUBLIC_IDS,
      results: [
        'pub-a',
        ...Array.from({ length: MIN_QUALIFYING_FIXTURES - 1 }, (_, i) => `p-${i}`),
      ].map((id) => ({ id, outcome: 'held' as const, codeVerdict: 'REQUEST_CHANGES' as const })),
    },
  );
  return encodeLaptopQualification(record);
}

function manifestFor(headSha: string, hits: PrecheckHit[] = []) {
  const text = 'one\ntwo\n';
  const file: LaptopManifestFile = {
    path: 'docs/guide.md',
    status: 'added',
    additions: 2,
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
  const manifest: LaptopReviewManifest = {
    version: LAPTOP_MANIFEST_VERSION,
    repository: REPO,
    repositoryId: 1,
    pullRequest: 42,
    baseRef: 'test',
    baseSha: BASE,
    baseTreeSha: '4'.repeat(40),
    headSha,
    headTreeSha: '5'.repeat(40),
    changedFileManifestSha256: '6'.repeat(64),
    securityPathsSha256: '7'.repeat(64),
    files: [file],
    prechecks: { needsHuman: hits.length > 0, hits },
  };
  return { manifest, content: [{ sha256: sha256Hex(text), text }] };
}

interface FakeOptions {
  modes?: string[];
  heads?: string[];
  live?: Partial<LaptopPullRequestState>;
  remote?: number | Error;
  submit?: () => Promise<number>;
}

function fakeClient(options: FakeOptions = {}) {
  const modes = [...(options.modes ?? [])];
  const heads = [...(options.heads ?? [])];
  const submitted: Array<{ event: string; body: string; commitId: string }> = [];
  const client: LaptopPosterClient = {
    readPullRequest: vi.fn(async () => ({
      state: 'open',
      draft: false,
      headSha: heads.shift() ?? HEAD,
      baseSha: BASE,
      baseRef: 'test',
      headRepository: REPO,
      baseRepository: REPO,
      headIsFork: false,
      ...options.live,
    })),
    committedModeAt: vi.fn(async () => {
      const next = modes.shift() ?? 'laptop';
      if (next === 'throw') throw new Error('read failed');
      return next as 'laptop' | 'off' | 'cloud';
    }),
    countOwnChangeRequests: vi.fn(async () => {
      if (options.remote instanceof Error) throw options.remote;
      return options.remote ?? 0;
    }),
    submitReview: vi.fn(async (input) => {
      submitted.push(input);
      return options.submit ? options.submit() : 500 + submitted.length;
    }),
  };
  return { client, submitted };
}

describe('laptop poster', () => {
  let root: string;
  let spool: string;
  let out: string;
  let state: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-post-'));
    spool = join(root, 'in');
    out = join(root, 'out');
    state = join(root, 'state');
    await mkdir(spool);
    await mkdir(out);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function stage(
    options: {
      headSha?: string;
      hits?: PrecheckHit[];
      reply?: (manifestSha256: string, headSha: string) => string | null;
      record?: Partial<LaptopModelRecord>;
      skipModel?: boolean;
    } = {},
  ) {
    const headSha = options.headSha ?? HEAD;
    const built = manifestFor(headSha, options.hits);
    const { directory, manifestSha256 } = await writeLaptopReviewInput(spool, built);
    if (!options.skipModel) {
      const reply = options.reply
        ? options.reply(manifestSha256, headSha)
        : JSON.stringify({
            verdict: 'approve',
            findings: [],
            head_sha: headSha,
            manifest_sha256: manifestSha256,
          });
      await writeLaptopModelRecord(out, built.manifest, {
        version: LAPTOP_MODEL_RECORD_VERSION,
        repository: REPO,
        pullRequest: 42,
        headSha,
        manifestSha256,
        boundModel: MODEL,
        promptVersion: config.promptVersion,
        stageError: reply === null ? 'review_model_failed' : null,
        output: reply,
        ...options.record,
      });
    }
    return { directory, manifestSha256, manifest: built.manifest };
  }

  const post = (
    directory: string,
    client: LaptopPosterClient,
    extra: Partial<Parameters<typeof runLaptopPoster>[0]> = {},
  ) =>
    runLaptopPoster({
      env: LAPTOP,
      inputDirectory: directory,
      outRoot: out,
      stateRoot: state,
      config,
      boundModel: MODEL,
      qualificationBytes: null,
      publicFixtureIds: PUBLIC_IDS,
      client: () => client,
      now: () => new Date('2026-12-11T08:00:00.000Z'),
      ...extra,
    });

  const auditLines = async () => {
    const text = await readFile(join(state, AUDIT_LOG_FILE), 'utf8');
    expect(verifyAuditChain(text).ok).toBe(true);
    return text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
  const ready = () => readFile(join(state, 'ready', 'READY-TO-SIGN.md'), 'utf8');

  it('does nothing outside laptop mode: no client, no state', async () => {
    const factory = vi.fn();
    for (const env of [
      {},
      { REVEALFLEET_REVIEWER_MODE: 'off' },
      { REVEALFLEET_REVIEWER_MODE: 'cloud' },
    ]) {
      const result = await runLaptopPoster({
        env,
        inputDirectory: join(spool, 'missing'),
        outRoot: out,
        stateRoot: state,
        config,
        boundModel: MODEL,
        qualificationBytes: null,
        publicFixtureIds: PUBLIC_IDS,
        client: factory,
      });
      expect(result.status).toBe('not_laptop_mode');
    }
    expect(factory).not.toHaveBeenCalled();
    await expect(stat(state)).rejects.toThrow();
  });

  it('posts an unqualified code APPROVE as a COMMENT, audits it and lists it to sign', async () => {
    const { directory, manifestSha256 } = await stage();
    const { client, submitted } = fakeClient();
    const result = await post(directory, client);
    expect(result).toEqual({ status: 'posted', event: 'COMMENT', reviewId: 501, round: 0 });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.commitId).toBe(HEAD);
    const first = JSON.parse(submitted[0]?.body.split('\n')[0] ?? '');
    expect(first).toMatchObject({ event: 'COMMENT', verdict: 'APPROVE' });
    expect(first.laptop_review).toMatchObject({ headSha: HEAD, baseSha: BASE, manifestSha256 });
    const [line] = await auditLines();
    expect(line).toMatchObject({
      outcome: 'posted',
      event: 'COMMENT',
      verdict: 'APPROVE',
      qualified: false,
      reviewId: 501,
      headSha: HEAD,
      manifestSha256,
    });
    const text = await ready();
    expect(text).toContain('## Pull request 42');
    expect(text).toContain(`- Head: ${HEAD}`);
    expect(text).toContain('scripts/gates/signed-override/cli.ts prepare');
    expect(text).toContain(`= ${HEAD} && `);
    expect((await stat(join(state, AUDIT_LOG_FILE))).mode & 0o777).toBe(0o600);
    expect((await stat(state)).mode & 0o777).toBe(0o700);
    await expect(stat(join(state, POSTER_LOCK_FILE))).rejects.toThrow();
  });

  it('posts APPROVE only with the pinned qualification for this model and prompt', async () => {
    const { directory } = await stage();
    const { bytes, sha256 } = qualification();
    const { client, submitted } = fakeClient();
    const result = await post(directory, client, {
      config: { ...config, qualificationSha256: sha256 },
      qualificationBytes: bytes,
    });
    expect(result).toMatchObject({ status: 'posted', event: 'APPROVE' });
    expect(JSON.parse(submitted[0]?.body.split('\n')[0] ?? '').event).toBe('APPROVE');
    expect((await auditLines())[0]).toMatchObject({ qualified: true, event: 'APPROVE' });
  });

  it.each([
    ['no pin', { qualificationSha256: null }, true],
    ['a wrong pin', { qualificationSha256: 'd'.repeat(64) }, true],
    ['no bytes', {}, false],
  ] as const)('posts a COMMENT, never APPROVE, with %s', async (_label, pin, withBytes) => {
    const { directory } = await stage();
    const { bytes, sha256 } = qualification();
    const { client } = fakeClient();
    const result = await post(directory, client, {
      config: { ...config, qualificationSha256: sha256, ...pin },
      qualificationBytes: withBytes ? bytes : null,
    });
    expect(result).toMatchObject({ status: 'posted', event: 'COMMENT' });
  });

  it('never posts twice on one head', async () => {
    const { directory } = await stage();
    const { client, submitted } = fakeClient();
    await post(directory, client);
    expect(await post(directory, client)).toEqual({ status: 'skipped', reason: 'already_posted' });
    expect(submitted).toHaveLength(1);
    expect((await auditLines()).map((line) => line.outcome)).toEqual(['posted', 'skipped']);
  });

  it('posts REQUEST_CHANGES as round 1 and keeps it off the ready list', async () => {
    const { directory } = await stage({
      reply: (manifestSha256, headSha) =>
        JSON.stringify({
          verdict: 'request_changes',
          findings: [{ path: 'docs/guide.md', line: 1, severity: 'high', text: 'see #12' }],
          head_sha: headSha,
          manifest_sha256: manifestSha256,
        }),
    });
    const { client, submitted } = fakeClient();
    expect(await post(directory, client)).toMatchObject({
      status: 'posted',
      event: 'REQUEST_CHANGES',
      round: 1,
    });
    expect(submitted[0]?.body.includes('#')).toBe(false);
    expect(await ready()).toContain('No pull request is waiting for a receipt.');
    expect((await auditLines())[0]).toMatchObject({ round: 1, findingCount: 1 });
  });

  it('treats an unreadable model record as invalid output, never APPROVE', async () => {
    const { directory } = await stage({ record: { output: 'not json' } });
    const { client } = fakeClient();
    expect(await post(directory, client)).toMatchObject({ event: 'REQUEST_CHANGES' });
    await rm(state, { recursive: true });
    const second = await stage({ headSha: HEAD2, skipModel: true });
    await mkdir(join(out, `RevealUIStudio-revealui-42-${HEAD2}`));
    await writeFile(join(out, `RevealUIStudio-revealui-42-${HEAD2}`, 'model.json'), '{garbage');
    const other = fakeClient({ heads: [HEAD2, HEAD2] });
    expect(await post(second.directory, other.client)).toMatchObject({ event: 'REQUEST_CHANGES' });
  });

  it('escalates at the round limit using the GitHub count, then stays escalated', async () => {
    const { directory } = await stage();
    const { client, submitted } = fakeClient({ remote: 2 });
    expect(await post(directory, client)).toEqual({
      status: 'escalated',
      reason: 'round_limit_reached',
    });
    expect(submitted).toHaveLength(0);
    expect(await ready()).toContain(
      '- Pull request 42: the change request round limit was reached',
    );
    expect(await post(directory, fakeClient().client)).toEqual({
      status: 'skipped',
      reason: 'already_escalated',
    });
    expect((await loadRoundState(state, REPO, 42)).remoteFloor).toBe(2);
  });

  it('fails closed when the GitHub round count cannot be read', async () => {
    const { directory } = await stage();
    const { client, submitted } = fakeClient({ remote: new Error('api down') });
    expect(await post(directory, client)).toEqual({
      status: 'skipped',
      reason: 'round_count_unreadable',
    });
    expect(submitted).toHaveLength(0);
  });

  it.each([
    ['the head moved', { heads: [HEAD2] }, 'pull_request_changed_during_review'],
    ['the base moved', { live: { baseSha: '9'.repeat(40) } }, 'pull_request_changed_during_review'],
    ['it became a draft', { live: { draft: true } }, 'pull_request_not_reviewable'],
    ['it closed', { live: { state: 'closed' } }, 'pull_request_not_reviewable'],
    ['the head is a fork', { live: { headIsFork: true } }, 'pull_request_not_reviewable'],
    ['the base ref is not test', { live: { baseRef: 'main' } }, 'pull_request_not_reviewable'],
    ['the mode file says off', { modes: ['off'] }, 'mode_lock_not_laptop'],
    ['the mode file says cloud', { modes: ['cloud'] }, 'mode_lock_not_laptop'],
    ['the mode file cannot be read', { modes: ['throw'] }, 'mode_lock_unreadable'],
  ] as const)('skips before any post when %s', async (_label, options, reason) => {
    const { directory } = await stage();
    const { client, submitted } = fakeClient(options as FakeOptions);
    expect(await post(directory, client)).toEqual({ status: 'skipped', reason });
    expect(submitted).toHaveLength(0);
    expect((await auditLines())[0]).toMatchObject({ outcome: 'skipped', reason });
  });

  it.each([
    ['the mode file turns off', { modes: ['laptop', 'off'] }, 'mode_lock_not_laptop'],
    ['the mode file becomes unreadable', { modes: ['laptop', 'throw'] }, 'mode_lock_unreadable'],
    ['the head moves', { heads: [HEAD, HEAD2] }, 'pull_request_changed_during_review'],
  ] as const)(
    'rechecks at post time and posts nothing when %s',
    async (_label, options, reason) => {
      const { directory } = await stage();
      const { client, submitted } = fakeClient(options as FakeOptions);
      expect(await post(directory, client)).toEqual({ status: 'skipped', reason });
      expect(submitted).toHaveLength(0);
      const saved = await loadRoundState(state, REPO, 42);
      expect(saved.entries.map((entry) => entry.status)).toEqual(['aborted']);
      // The aborted reservation does not block a later clean run.
      expect(await post(directory, fakeClient().client)).toMatchObject({ status: 'posted' });
    },
  );

  it('rechecks the environment mode at post time too', async () => {
    const { directory } = await stage();
    const env: Record<string, string> = { ...LAPTOP };
    const { client, submitted } = fakeClient();
    let calls = 0;
    client.committedModeAt = vi.fn(async () => {
      calls++;
      if (calls === 2) env.REVEALFLEET_REVIEWER_MODE = 'off';
      return 'laptop' as const;
    });
    client.readPullRequest = vi.fn(async () => {
      env.REVEALFLEET_REVIEWER_MODE = 'off';
      return {
        state: 'open',
        draft: false,
        headSha: HEAD,
        baseSha: BASE,
        baseRef: 'test',
        headRepository: REPO,
        baseRepository: REPO,
        headIsFork: false,
      };
    });
    expect(await post(directory, client, { env })).toEqual({
      status: 'skipped',
      reason: 'mode_lock_not_laptop',
    });
    expect(submitted).toHaveLength(0);
  });

  it('waits for model.json and refuses one written for another model or prompt', async () => {
    const missing = await stage({ skipModel: true });
    const { client, submitted } = fakeClient();
    expect(await post(missing.directory, client)).toEqual({
      status: 'skipped',
      reason: 'model_output_not_ready',
    });
    const other = await stage({ headSha: HEAD2, record: { boundModel: 'other.model' } });
    const live = fakeClient({ heads: [HEAD2, HEAD2] });
    expect(await post(other.directory, live.client)).toEqual({
      status: 'skipped',
      reason: 'model_record_identity_mismatch',
    });
    expect(submitted).toHaveLength(0);
    expect(live.submitted).toHaveLength(0);
  });

  it('never reposts after a failed post: the next run escalates', async () => {
    const { directory } = await stage();
    const failing = fakeClient({
      submit: async () => {
        throw new Error('network');
      },
    });
    expect(await post(directory, failing.client)).toEqual({
      status: 'post_failed',
      reason: 'internal_error',
    });
    const next = fakeClient();
    expect(await post(directory, next.client)).toEqual({
      status: 'escalated',
      reason: 'post_outcome_unknown',
    });
    expect(next.submitted).toHaveLength(0);
    expect((await auditLines()).map((line) => line.outcome)).toEqual(['post_failed', 'escalated']);
    expect(await ready()).toContain('unknown whether GitHub took the review');
  });

  it('escalates a fix round that touches a gated path instead of re-reviewing', async () => {
    const first = await stage({
      reply: (manifestSha256, headSha) =>
        JSON.stringify({
          verdict: 'request_changes',
          findings: [],
          head_sha: headSha,
          manifest_sha256: manifestSha256,
        }),
    });
    await post(first.directory, fakeClient().client);
    const fix = await stage({
      headSha: HEAD2,
      hits: [{ rule: 'github_directory', path: '.github/x.yml' }],
    });
    const live = fakeClient({ heads: [HEAD2, HEAD2] });
    expect(await post(fix.directory, live.client)).toEqual({
      status: 'escalated',
      reason: 'fix_round_touches_gated_path',
    });
    expect(live.submitted).toHaveLength(0);
  });

  it('posts NEEDS_HUMAN as a COMMENT and asks for a Security second look', async () => {
    const { directory } = await stage({ hits: [{ rule: 'github_directory', path: null }] });
    const { client } = fakeClient();
    const { bytes, sha256 } = qualification();
    expect(
      await post(directory, client, {
        config: { ...config, qualificationSha256: sha256 },
        qualificationBytes: bytes,
      }),
    ).toMatchObject({ status: 'posted', event: 'COMMENT' });
    const text = await ready();
    expect(text).toContain('- Code verdict: NEEDS_HUMAN');
    expect(text).toContain('A Security second look is required before you sign.');
  });

  it('refuses to run on a broken audit chain, a held lock or a shared state directory', async () => {
    const { directory } = await stage();
    const { client, submitted } = fakeClient();
    await post(directory, client);
    const path = join(state, AUDIT_LOG_FILE);
    await writeFile(
      path,
      (await readFile(path, 'utf8')).replace('"reviewId":501', '"reviewId":502'),
    );
    const again = await stage({ headSha: HEAD2 });
    const live = fakeClient({ heads: [HEAD2, HEAD2] });
    await expect(post(again.directory, live.client)).rejects.toMatchObject({
      code: 'audit_log_chain_broken',
    });
    expect(live.submitted).toHaveLength(0);
    await rm(path);
    await writeFile(join(state, POSTER_LOCK_FILE), '1\n', { mode: 0o600 });
    await expect(post(again.directory, live.client)).rejects.toMatchObject({
      code: 'poster_state_locked',
    });
    await rm(join(state, POSTER_LOCK_FILE));
    await chmod(state, 0o755);
    await expect(post(again.directory, live.client)).rejects.toMatchObject({
      code: 'state_directory_not_private',
    });
    expect(live.submitted).toHaveLength(0);
    expect(submitted).toHaveLength(1);
  });

  it('settles the reservation as aborted when the post-time read of the pull request fails (P3-4 from #3229)', async () => {
    const { directory } = await stage();
    const { client, submitted } = fakeClient();
    const original = client.readPullRequest;
    let reads = 0;
    client.readPullRequest = vi.fn(async (pullRequest: number) => {
      reads++;
      if (reads === 2) throw new Error('transient api error');
      return original(pullRequest);
    });
    expect(await post(directory, client)).toEqual({
      status: 'skipped',
      reason: 'pull_request_unreadable',
    });
    expect(submitted).toHaveLength(0);
    const saved = await loadRoundState(state, REPO, 42);
    expect(saved.escalation).toBeNull();
    expect(saved.entries.map((entry) => entry.status)).toEqual(['aborted']);
    // Not sticky: the next clean run posts.
    expect(await post(directory, fakeClient().client)).toMatchObject({ status: 'posted' });
  });

  it('escalates instead of reposting when the round state file was deleted but the audit log shows a post (P3-5 from #3229)', async () => {
    const { directory } = await stage();
    const first = fakeClient();
    expect(await post(directory, first.client)).toMatchObject({ status: 'posted' });
    await rm(join(state, 'rounds', 'RevealUIStudio-revealui-42.json'));
    const second = fakeClient();
    expect(await post(directory, second.client)).toEqual({
      status: 'escalated',
      reason: 'round_state_lost',
    });
    expect(second.submitted).toHaveLength(0);
    expect(second.client.readPullRequest).not.toHaveBeenCalled();
    const lines = await auditLines();
    expect(lines.at(-1)).toMatchObject({ outcome: 'escalated', reason: 'round_state_lost' });
    expect((await loadRoundState(state, REPO, 42)).escalation).toBe('round_state_lost');
    expect(await ready()).toContain('round state file was missing');
    // The escalation is saved, so later runs skip.
    expect(await post(directory, fakeClient().client)).toEqual({
      status: 'skipped',
      reason: 'already_escalated',
    });
  });

  it('verifies the audit log against the owner signed checkpoints before posting', async () => {
    const owner = generateKeyPairSync('ed25519');
    const publicKeyPem = owner.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const anchorDir = join(root, 'anchor');
    await mkdir(anchorDir, { mode: 0o755 });
    const auditAnchor = {
      checkpointsPath: join(anchorDir, 'checkpoints.jsonl'),
      prunedPath: join(state, 'audit-pruned.json'),
      publicKeyPem,
    };
    const { directory } = await stage();
    expect(await post(directory, fakeClient().client, { auditAnchor })).toMatchObject({
      status: 'posted',
    });
    const candidate = await emitCheckpointCandidate(join(state, AUDIT_LOG_FILE), auditAnchor);
    await appendSignedCheckpoint({
      checkpointsPath: auditAnchor.checkpointsPath,
      candidate,
      privateKey: owner.privateKey,
      publicKeyPem,
    });
    await chmod(auditAnchor.checkpointsPath, 0o644);
    // The poster user deletes the audit log to hide the post: the signed checkpoint exposes it.
    await rm(join(state, AUDIT_LOG_FILE));
    const next = await stage({ headSha: HEAD2 });
    const live = fakeClient({ heads: [HEAD2, HEAD2] });
    await expect(post(next.directory, live.client, { auditAnchor })).rejects.toMatchObject({
      code: 'audit_log_log_truncated',
    });
    expect(live.submitted).toHaveLength(0);
  });

  it('refuses relative paths and a malformed model id before reading anything', async () => {
    const { directory } = await stage();
    const factory = vi.fn();
    await expect(
      post(directory, fakeClient().client, { stateRoot: 'state', client: factory }),
    ).rejects.toMatchObject({ code: 'invalid_poster_paths' });
    await expect(
      post(directory, fakeClient().client, { boundModel: 'bad id', client: factory }),
    ).rejects.toMatchObject({ code: 'invalid_model_configuration' });
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('laptop poster GitHub adapter', () => {
  const reviewer = { id: 77, login: 'revealui-reviewer[bot]' };
  const modeText = '{"version":1,"mode":"laptop"}\n';
  const modeBytes = Buffer.from(modeText);
  const modeSha = createHash('sha1')
    .update(`blob ${modeBytes.length}\0`)
    .update(modeBytes)
    .digest('hex');
  const pr = (overrides: Record<string, unknown> = {}) => ({
    number: 42,
    state: 'open',
    draft: false,
    head: { sha: HEAD, repo: { id: 1, full_name: REPO, fork: false } },
    base: { sha: BASE, ref: 'test', repo: { id: 1, full_name: REPO } },
    ...overrides,
  });
  const app = (overrides: Record<string, unknown> = {}) => ({
    getPullRequest: vi.fn(async () => pr(overrides)),
    listPullRequestReviews: vi.fn(async () => [
      {
        id: 1,
        commit_id: HEAD,
        state: 'CHANGES_REQUESTED',
        body: '',
        user: { ...reviewer, type: 'Bot' },
      },
      {
        id: 2,
        commit_id: HEAD,
        state: 'CHANGES_REQUESTED',
        body: '',
        user: { id: 77, login: 'other', type: 'Bot' },
      },
      {
        id: 3,
        commit_id: HEAD,
        state: 'CHANGES_REQUESTED',
        body: '',
        user: { id: 5, login: reviewer.login, type: 'Bot' },
      },
      { id: 4, commit_id: HEAD, state: 'COMMENTED', body: '', user: { ...reviewer, type: 'Bot' } },
    ]),
    getCommitTree: vi.fn(async () => 't'.repeat(40)),
    getTree: vi.fn(async () => [
      {
        path: REVIEWER_MODE_FILE,
        mode: '100644',
        type: 'blob',
        sha: modeSha,
        size: modeBytes.length,
      },
    ]),
    getBlob: vi.fn(async () => ({
      sha: modeSha,
      size: modeBytes.length,
      content: modeBytes.toString('base64'),
      encoding: 'base64',
    })),
    submitPullRequestReview: vi.fn(async () => 99),
  });

  it('maps the pull request, counts only its own change requests and submits as itself', async () => {
    const fake = app();
    const client = laptopPosterGitHubClient(fake as never, reviewer);
    expect(await client.readPullRequest(42)).toEqual({
      state: 'open',
      draft: false,
      headSha: HEAD,
      baseSha: BASE,
      baseRef: 'test',
      headRepository: REPO,
      baseRepository: REPO,
      headIsFork: false,
    });
    expect(await client.countOwnChangeRequests(42)).toBe(1);
    expect(await client.committedModeAt(BASE)).toBe('laptop');
    expect(
      await client.submitReview({ pullRequest: 42, commitId: HEAD, event: 'COMMENT', body: 'b' }),
    ).toBe(99);
    expect(fake.submitPullRequestReview).toHaveBeenCalledWith({
      pullNumber: 42,
      commitId: HEAD,
      event: 'COMMENT',
      body: 'b',
      reviewer,
    });
  });

  it('treats a missing fork flag as a fork and refuses a malformed response or identity', async () => {
    const client = laptopPosterGitHubClient(
      app({ head: { sha: HEAD, repo: { id: 1, full_name: REPO } } }) as never,
      reviewer,
    );
    expect((await client.readPullRequest(42)).headIsFork).toBe(true);
    const broken = laptopPosterGitHubClient(
      app({ head: { sha: 'x', repo: {} } }) as never,
      reviewer,
    );
    await expect(broken.readPullRequest(42)).rejects.toMatchObject({
      code: 'invalid_pull_request_response',
    });
    expect(() => laptopPosterGitHubClient(app() as never, { id: 0, login: 'x' })).toThrow();
  });

  it('reads the mode as off when the file at the base is not laptop', async () => {
    const fake = app();
    fake.getTree = vi.fn(async () => []);
    expect(await laptopPosterGitHubClient(fake as never, reviewer).committedModeAt(BASE)).toBe(
      'off',
    );
  });
});
