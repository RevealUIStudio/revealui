import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUDIT_RETENTION_DAYS,
  type AuditAnchorConfig,
  appendAnchoredAuditEntry,
  appendSignedCheckpoint,
  buildCheckpointBody,
  checkpointHash,
  checkpointLine,
  emitCheckpointCandidate,
  parseCheckpoints,
  pruneAuditLog,
  readAnchoredAudit,
  signCheckpoint,
  verifyAnchoredAudit,
} from './audit-anchor.js';
import {
  AUDIT_GENESIS,
  encodeAuditLine,
  type LaptopAuditFields,
  verifyAuditChain,
} from './audit-log.js';

const DAY = 24 * 60 * 60 * 1000;
const fields = (pullRequest: number): LaptopAuditFields => ({
  version: 1,
  time: '2026-12-11T08:00:00.000Z',
  repository: 'RevealUIStudio/revealui',
  pullRequest,
  headSha: '1'.repeat(40),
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

function chain(count: number): { text: string; hashes: string[] } {
  let prev = AUDIT_GENESIS;
  let text = '';
  const hashes: string[] = [];
  for (let index = 0; index < count; index++) {
    const { line, hash } = encodeAuditLine(prev, fields(index + 1));
    text += line;
    hashes.push(hash);
    prev = hash;
  }
  return { text, hashes };
}

const owner = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const publicPem = owner.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function checkpointAt(
  count: number,
  head: string,
  createdAt: Date,
  previous: ReturnType<typeof signCheckpoint> | null,
  key = owner.privateKey,
) {
  return signCheckpoint(
    buildCheckpointBody({ count, head, createdAt, previous, publicKey: owner.publicKey }),
    key,
  );
}

describe('signed audit checkpoints (P3-1 and P3-2 from #3229)', () => {
  const t0 = new Date('2026-06-01T00:00:00.000Z');
  const now = new Date('2026-12-11T12:00:00.000Z');

  it('accepts a log that matches its checkpoints and catches truncation behind one', () => {
    const { text, hashes } = chain(4);
    const c2 = checkpointAt(2, hashes[1] ?? '', t0, null);
    const c4 = checkpointAt(4, hashes[3] ?? '', new Date(t0.getTime() + DAY), c2);
    const checkpoints = [c2, c4];
    expect(verifyAnchoredAudit({ logText: text, checkpoints, pruned: null, now })).toMatchObject({
      ok: true,
      totalCount: 4,
      anchoredCount: 4,
    });
    const lines = text.split('\n');
    const cut = `${lines.slice(0, 3).join('\n')}\n`;
    expect(verifyAnchoredAudit({ logText: cut, checkpoints, pruned: null, now })).toMatchObject({
      ok: false,
      reason: 'log_truncated',
    });
    expect(verifyAnchoredAudit({ logText: '', checkpoints, pruned: null, now })).toMatchObject({
      ok: false,
      reason: 'log_truncated',
    });
    // Lines after the newest checkpoint are covered by the plain chain only.
    expect(
      verifyAnchoredAudit({ logText: text, checkpoints: [c2], pruned: null, now }),
    ).toMatchObject({ ok: true, anchoredCount: 2 });
  });

  it('catches a chain rebuilt by the poster user: the new hashes do not match the signed head', () => {
    const { text, hashes } = chain(3);
    const c3 = checkpointAt(3, hashes[2] ?? '', t0, null);
    let prev = AUDIT_GENESIS;
    let rebuilt = '';
    for (let index = 0; index < 3; index++) {
      const edited = fields(index === 1 ? 99 : index + 1);
      const { line, hash } = encodeAuditLine(prev, edited);
      rebuilt += line;
      prev = hash;
    }
    expect(verifyAuditChain(rebuilt)).toMatchObject({ ok: true });
    expect(
      verifyAnchoredAudit({ logText: rebuilt, checkpoints: [c3], pruned: null, now }),
    ).toMatchObject({ ok: false, reason: 'checkpoint_mismatch' });
    expect(
      verifyAnchoredAudit({ logText: text, checkpoints: [c3], pruned: null, now }),
    ).toMatchObject({ ok: true });
  });

  it('rejects checkpoints with a foreign key, an edit, a gap or a bad order', () => {
    const { hashes } = chain(3);
    const c1 = checkpointAt(1, hashes[0] ?? '', t0, null);
    const c3 = checkpointAt(3, hashes[2] ?? '', new Date(t0.getTime() + DAY), c1);
    expect(parseCheckpoints(checkpointLine(c1) + checkpointLine(c3), publicPem)).toHaveLength(2);
    expect(parseCheckpoints('', publicPem)).toEqual([]);
    const foreign = checkpointAt(1, hashes[0] ?? '', t0, null, stranger.privateKey);
    expect(() => parseCheckpoints(checkpointLine(foreign), publicPem)).toThrow(
      'audit_anchor_invalid',
    );
    const edited = checkpointLine({ ...c1, count: 2 });
    expect(() => parseCheckpoints(edited, publicPem)).toThrow('audit_anchor_invalid');
    // Dropping the first checkpoint breaks the link of the second to its predecessor.
    expect(() => parseCheckpoints(checkpointLine(c3), publicPem)).toThrow('audit_anchor_invalid');
    expect(() => parseCheckpoints(checkpointLine(c3) + checkpointLine(c1), publicPem)).toThrow(
      'audit_anchor_invalid',
    );
    expect(() => parseCheckpoints(checkpointLine(c1).slice(0, -1), publicPem)).toThrow(
      'audit_anchor_invalid',
    );
  });

  it('only prunes behind a signed checkpoint that is itself older than the retention', () => {
    const { text, hashes } = chain(5);
    const old = new Date(now.getTime() - (AUDIT_RETENTION_DAYS + 1) * DAY);
    const c3 = checkpointAt(3, hashes[2] ?? '', old, null);
    const retained = `${text.split('\n').slice(3).join('\n')}`;
    const record = {
      version: 1 as const,
      kind: 'audit_pruned' as const,
      count: 3,
      head: hashes[2] ?? '',
      checkpointSha256: checkpointHash(c3),
      prunedAt: now.toISOString(),
    };
    const ok = verifyAnchoredAudit({
      logText: retained,
      checkpoints: [c3],
      pruned: record,
      now,
    });
    expect(ok).toMatchObject({ ok: true, totalCount: 5, baseCount: 3 });
    // A prune record naming no signed checkpoint is refused.
    expect(
      verifyAnchoredAudit({ logText: retained, checkpoints: [], pruned: record, now }),
    ).toMatchObject({ ok: false, reason: 'pruned_base_unanchored' });
    // A prune behind a checkpoint that is too recent is refused.
    expect(
      verifyAnchoredAudit({
        logText: retained,
        checkpoints: [c3],
        pruned: record,
        now: new Date(old.getTime() + 5 * DAY),
      }),
    ).toMatchObject({ ok: false, reason: 'pruned_base_too_recent' });
    // An unapplied prune (log still starts at genesis) still verifies.
    expect(
      verifyAnchoredAudit({ logText: text, checkpoints: [c3], pruned: record, now }),
    ).toMatchObject({ ok: true, totalCount: 5, baseCount: 0 });
    // Truncating the retained tail below a later checkpoint is still detected.
    const c5 = checkpointAt(5, hashes[4] ?? '', new Date(old.getTime() + DAY), c3);
    const short = `${retained.split('\n').slice(0, 1).join('\n')}\n`;
    expect(
      verifyAnchoredAudit({ logText: short, checkpoints: [c3, c5], pruned: record, now }),
    ).toMatchObject({ ok: false, reason: 'log_truncated' });
  });
});

describe('anchored audit files, checkpoint signing and prune', () => {
  let root: string;
  let anchor: AuditAnchorConfig;
  let logPath: string;
  let current: Date;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'rvw-anchor-'));
    logPath = join(root, 'audit.jsonl');
    current = new Date('2026-03-01T00:00:00.000Z');
    anchor = {
      checkpointsPath: join(root, 'checkpoints.jsonl'),
      prunedPath: join(root, 'audit-pruned.json'),
      publicKeyPem: publicPem,
      now: () => current,
    };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function sign(): Promise<void> {
    const candidate = await emitCheckpointCandidate(logPath, anchor);
    await appendSignedCheckpoint({
      checkpointsPath: anchor.checkpointsPath,
      candidate,
      privateKey: owner.privateKey,
      publicKeyPem: publicPem,
    });
    await chmod(anchor.checkpointsPath, 0o644);
  }

  it('emits, signs, verifies, refuses a stale candidate and keeps appending', async () => {
    await expect(emitCheckpointCandidate(logPath, anchor)).rejects.toThrow('audit_log_empty');
    await appendAnchoredAuditEntry(logPath, fields(1), anchor);
    await appendAnchoredAuditEntry(logPath, fields(2), anchor);
    const stale = await emitCheckpointCandidate(logPath, anchor);
    await sign();
    expect(await readFile(anchor.checkpointsPath, 'utf8')).toContain('"count":2');
    await expect(emitCheckpointCandidate(logPath, anchor)).rejects.toThrow(
      'audit_checkpoint_current',
    );
    await expect(
      appendSignedCheckpoint({
        checkpointsPath: anchor.checkpointsPath,
        candidate: stale,
        privateKey: owner.privateKey,
        publicKeyPem: publicPem,
      }),
    ).rejects.toThrow('audit_checkpoint_not_continuing');
    await appendAnchoredAuditEntry(logPath, fields(3), anchor);
    expect(await readAnchoredAudit(logPath, anchor)).toMatchObject({
      totalCount: 3,
      anchoredCount: 2,
    });
  });

  it('refuses to append once the log was truncated behind a checkpoint or the file is writable by others', async () => {
    await appendAnchoredAuditEntry(logPath, fields(1), anchor);
    await appendAnchoredAuditEntry(logPath, fields(2), anchor);
    await sign();
    const text = await readFile(logPath, 'utf8');
    await writeFile(logPath, `${text.split('\n')[0]}\n`, { mode: 0o600 });
    await expect(appendAnchoredAuditEntry(logPath, fields(9), anchor)).rejects.toThrow(
      'audit_log_log_truncated',
    );
    await writeFile(logPath, text, { mode: 0o600 });
    await expect(appendAnchoredAuditEntry(logPath, fields(3), anchor)).resolves.toHaveLength(64);
    await chmod(anchor.checkpointsPath, 0o664);
    await expect(readAnchoredAudit(logPath, anchor)).rejects.toThrow('audit_anchor_invalid');
  });

  it('prunes only entries behind an old signed checkpoint, then keeps verifying and appending', async () => {
    for (let index = 1; index <= 4; index++)
      await appendAnchoredAuditEntry(logPath, fields(index), anchor);
    await sign();
    current = new Date(current.getTime() + 10 * DAY);
    expect(await pruneAuditLog({ logPath, anchor, apply: true })).toMatchObject({
      status: 'nothing_to_prune',
    });
    await appendAnchoredAuditEntry(logPath, fields(5), anchor);
    current = new Date(current.getTime() + (AUDIT_RETENTION_DAYS + 1) * DAY);
    const dry = await pruneAuditLog({ logPath, anchor, apply: false });
    expect(dry).toMatchObject({ status: 'dry_run', dropped: 4, retained: 1, totalCount: 5 });
    expect((await readFile(logPath, 'utf8')).split('\n').length).toBe(6);
    expect(await pruneAuditLog({ logPath, anchor, apply: true })).toMatchObject({
      status: 'pruned',
      dropped: 4,
      retained: 1,
    });
    expect(await readAnchoredAudit(logPath, anchor)).toMatchObject({
      totalCount: 5,
      baseCount: 4,
    });
    await appendAnchoredAuditEntry(logPath, fields(6), anchor);
    expect(await readAnchoredAudit(logPath, anchor)).toMatchObject({
      totalCount: 6,
      baseCount: 4,
    });
    expect(await pruneAuditLog({ logPath, anchor, apply: true })).toMatchObject({
      status: 'nothing_to_prune',
    });
    // Without the prune record the shorter log no longer verifies against the signed head.
    await rm(anchor.prunedPath);
    await expect(readAnchoredAudit(logPath, anchor)).rejects.toThrow('audit_log_chain_broken');
  });
});
