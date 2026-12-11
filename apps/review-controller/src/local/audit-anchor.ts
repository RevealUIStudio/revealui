import { createPublicKey, type KeyObject, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { GitHubAppError } from '../github-app.js';
import {
  AUDIT_CHAIN_GENESIS_BASE,
  AUDIT_GENESIS,
  type AuditChainBase,
  encodeAuditLine,
  type LaptopAuditEntry,
  type LaptopAuditFields,
  readAuditLogText,
  verifyAuditChain,
} from './audit-log.js';
import { canonicalJson, sha256Hex } from './manifest.js';
import { appendPrivateFile, writeFileAtomic } from './private-file.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './strict-json.js';
import { isSha256Hex } from './text-shape.js';

/**
 * Owner signed audit anchors (Security P3-1 and P3-2 from #3229).
 *
 * The audit chain is written by the poster user, so anyone with that user's
 * file access can rebuild it or drop lines from its end. A checkpoint pins
 * the chain head and entry count at one moment and is signed with an Ed25519
 * key the poster user never holds: the owner signs, the poster only holds the
 * public key. Checkpoints live in a file the poster user can read and cannot
 * write (root owned, see install-spec.ts). Verification then fails when the
 * log is shorter than a checkpoint (truncation back to that checkpoint is
 * detected), when the entry at a checkpoint's count has another hash (the
 * chain was rebuilt or edited at or before it), or when a checkpoint is not
 * signed by the owner key. Lines added after the newest checkpoint are
 * covered by the plain chain only until the next checkpoint, so the owner
 * signs a new checkpoint on a schedule.
 *
 * Retention (plan A3, 90 days): a prune may only drop entries that a signed
 * checkpoint already covers and that checkpoint must itself be at least the
 * retention period old, so everything dropped is older than the retention.
 * The prune is recorded in a small file naming that checkpoint, and the
 * retained log then chains from the checkpoint head instead of the genesis
 * sentinel.
 */
export const AUDIT_CHECKPOINT_VERSION = 1;
export const AUDIT_RETENTION_DAYS = 90;
export const AUDIT_ANCHOR_FILE_MAX_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_KEYS = [
  'version',
  'kind',
  'count',
  'head',
  'createdAt',
  'prevCheckpoint',
  'keyId',
  'signature',
] as const;
const PRUNED_KEYS = ['version', 'kind', 'count', 'head', 'checkpointSha256', 'prunedAt'] as const;

export interface AuditCheckpointBody {
  version: typeof AUDIT_CHECKPOINT_VERSION;
  kind: 'audit_checkpoint';
  /** Total entries ever written, including any pruned. */
  count: number;
  /** Hash of the entry at that count (the genesis sentinel at count 0). */
  head: string;
  createdAt: string;
  /** sha256 of the previous checkpoint line without its newline, or the genesis sentinel. */
  prevCheckpoint: string;
  /** sha256 of the signer public key (SPKI DER, hex). */
  keyId: string;
}

export interface AuditCheckpoint extends AuditCheckpointBody {
  signature: string;
}

export interface AuditPrunedRecord {
  version: typeof AUDIT_CHECKPOINT_VERSION;
  kind: 'audit_pruned';
  /** Entries dropped from the front of the log. */
  count: number;
  /** Hash of the last dropped entry; the first retained line chains to it. */
  head: string;
  /** sha256 of the signed checkpoint line that covers the dropped entries. */
  checkpointSha256: string;
  prunedAt: string;
}

export interface AuditAnchorConfig {
  checkpointsPath: string;
  prunedPath: string;
  /** The owner's Ed25519 public key, SPKI PEM. */
  publicKeyPem: string;
  now?: () => Date;
  retentionDays?: number;
}

export function auditKeyId(publicKey: KeyObject): string {
  return sha256Hex(publicKey.export({ type: 'spki', format: 'der' }));
}

function loadPublicKey(pem: string): KeyObject {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
    return key;
  } catch {
    throw new GitHubAppError('audit_anchor_invalid');
  }
}

function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24 || !value.endsWith('Z')) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function signedBytes(body: AuditCheckpointBody): Buffer {
  return Buffer.from(canonicalJson(body), 'utf8');
}

export function checkpointLine(checkpoint: AuditCheckpoint): string {
  return `${canonicalJson(checkpoint)}\n`;
}

/** sha256 of one checkpoint line without its newline. */
export function checkpointHash(checkpoint: AuditCheckpoint): string {
  return sha256Hex(canonicalJson(checkpoint));
}

/** Build the unsigned checkpoint for the current verified log. The poster side can print this. */
export function buildCheckpointBody(input: {
  count: number;
  head: string;
  createdAt: Date;
  previous: AuditCheckpoint | null;
  publicKey: KeyObject;
}): AuditCheckpointBody {
  if (!(isCount(input.count) && isSha256Hex(input.head)))
    throw new GitHubAppError('audit_anchor_invalid');
  return {
    version: AUDIT_CHECKPOINT_VERSION,
    kind: 'audit_checkpoint',
    count: input.count,
    head: input.head,
    createdAt: input.createdAt.toISOString(),
    prevCheckpoint: input.previous === null ? AUDIT_GENESIS : checkpointHash(input.previous),
    keyId: auditKeyId(input.publicKey),
  };
}

/** Sign a checkpoint body with the owner's Ed25519 private key (done only in the owner's terminal). */
export function signCheckpoint(body: AuditCheckpointBody, privateKey: KeyObject): AuditCheckpoint {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new GitHubAppError('audit_anchor_invalid');
  return { ...body, signature: sign(null, signedBytes(body), privateKey).toString('base64') };
}

/**
 * Strictly parse and verify a checkpoint file: canonical lines, a valid
 * owner signature on each, the owner key id, strictly increasing counts and
 * times that do not go back, and each line chained to the one before it.
 * Throws audit_anchor_invalid otherwise. An empty file is no checkpoints.
 */
export function parseCheckpoints(text: string, publicKeyPem: string): AuditCheckpoint[] {
  const key = loadPublicKey(publicKeyPem);
  const keyId = auditKeyId(key);
  const fail = (): never => {
    throw new GitHubAppError('audit_anchor_invalid');
  };
  if (text.length === 0) return [];
  if (!text.endsWith('\n')) fail();
  const result: AuditCheckpoint[] = [];
  let prevHash = AUDIT_GENESIS;
  for (const line of text.slice(0, -1).split('\n')) {
    let parsed: unknown;
    try {
      parsed = parseStrictJson(line);
    } catch {
      return fail();
    }
    if (!(isJsonObject(parsed) && hasExactKeys(parsed, CHECKPOINT_KEYS))) return fail();
    const previous = result.at(-1);
    if (
      canonicalJson(parsed) !== line ||
      parsed.version !== AUDIT_CHECKPOINT_VERSION ||
      parsed.kind !== 'audit_checkpoint' ||
      !isCount(parsed.count) ||
      parsed.count === 0 ||
      !isSha256Hex(parsed.head) ||
      !isIsoTime(parsed.createdAt) ||
      !isSha256Hex(parsed.prevCheckpoint) ||
      parsed.prevCheckpoint !== prevHash ||
      parsed.keyId !== keyId ||
      typeof parsed.signature !== 'string' ||
      (previous !== undefined &&
        (parsed.count <= previous.count || parsed.createdAt < previous.createdAt))
    )
      fail();
    const checkpoint = parsed as unknown as AuditCheckpoint;
    const { signature, ...body } = checkpoint;
    const signatureBytes = Buffer.from(signature, 'base64');
    if (
      signatureBytes.toString('base64') !== signature ||
      !verify(null, signedBytes(body), key, signatureBytes)
    )
      fail();
    result.push(checkpoint);
    prevHash = checkpointHash(checkpoint);
  }
  return result;
}

export function parsePrunedRecord(text: string): AuditPrunedRecord {
  const fail = (): never => {
    throw new GitHubAppError('audit_anchor_invalid');
  };
  if (!text.endsWith('\n')) fail();
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text.slice(0, -1));
  } catch {
    return fail();
  }
  if (!(isJsonObject(parsed) && hasExactKeys(parsed, PRUNED_KEYS))) return fail();
  if (
    canonicalJson(parsed) !== text.slice(0, -1) ||
    parsed.version !== AUDIT_CHECKPOINT_VERSION ||
    parsed.kind !== 'audit_pruned' ||
    !isCount(parsed.count) ||
    parsed.count === 0 ||
    !isSha256Hex(parsed.head) ||
    !isSha256Hex(parsed.checkpointSha256) ||
    !isIsoTime(parsed.prunedAt)
  )
    fail();
  return parsed as unknown as AuditPrunedRecord;
}

export function encodePrunedRecord(record: AuditPrunedRecord): Buffer {
  return Buffer.from(`${canonicalJson(record)}\n`, 'utf8');
}

export type AnchoredAuditCheck =
  | {
      ok: true;
      head: string;
      /** Total entries ever written, including pruned ones. */
      totalCount: number;
      /** Entries dropped from the front by a prune. */
      baseCount: number;
      entries: LaptopAuditEntry[];
      hashes: string[];
      /** Newest signed checkpoint that the log was checked against, if any. */
      anchoredCount: number;
      checkpoints: AuditCheckpoint[];
    }
  | {
      ok: false;
      reason:
        | 'chain_broken'
        | 'checkpoint_mismatch'
        | 'log_truncated'
        | 'pruned_base_too_recent'
        | 'pruned_base_unanchored';
      line?: number;
    };

function firstPrev(text: string): string | null {
  if (text.length === 0) return null;
  const first = text.split('\n', 1)[0] ?? '';
  try {
    const parsed = parseStrictJson(first);
    return isJsonObject(parsed) && typeof parsed.prev === 'string' ? parsed.prev : null;
  } catch {
    return null;
  }
}

/**
 * Verify the log text against signed checkpoints and an optional prune
 * record. Pure: the caller reads the files.
 */
export function verifyAnchoredAudit(input: {
  logText: string;
  checkpoints: readonly AuditCheckpoint[];
  pruned: AuditPrunedRecord | null;
  now: Date;
  retentionDays?: number;
}): AnchoredAuditCheck {
  const retentionMs = (input.retentionDays ?? AUDIT_RETENTION_DAYS) * DAY_MS;
  let base: AuditChainBase = AUDIT_CHAIN_GENESIS_BASE;
  if (input.pruned !== null) {
    const pruned = input.pruned;
    const covering = input.checkpoints.find(
      (checkpoint) =>
        checkpoint.count === pruned.count &&
        checkpoint.head === pruned.head &&
        checkpointHash(checkpoint) === pruned.checkpointSha256,
    );
    if (covering === undefined) return { ok: false, reason: 'pruned_base_unanchored' };
    if (input.now.getTime() - Date.parse(covering.createdAt) < retentionMs)
      return { ok: false, reason: 'pruned_base_too_recent' };
    const prev = firstPrev(input.logText);
    // A log that still starts at the genesis sentinel is a prune that has not been applied yet.
    base =
      prev === AUDIT_GENESIS
        ? AUDIT_CHAIN_GENESIS_BASE
        : { head: pruned.head, count: pruned.count };
  }
  const chain = verifyAuditChain(input.logText, base);
  if (!chain.ok) return { ok: false, reason: 'chain_broken', line: chain.line };
  const totalCount = base.count + chain.count;
  let anchoredCount = 0;
  for (const checkpoint of input.checkpoints) {
    if (checkpoint.count > totalCount) return { ok: false, reason: 'log_truncated' };
    if (checkpoint.count < base.count) continue;
    const hash =
      checkpoint.count === base.count ? base.head : chain.hashes[checkpoint.count - base.count - 1];
    if (hash !== checkpoint.head) return { ok: false, reason: 'checkpoint_mismatch' };
    anchoredCount = checkpoint.count;
  }
  return {
    ok: true,
    head: chain.head,
    totalCount,
    baseCount: base.count,
    entries: chain.entries,
    hashes: chain.hashes,
    anchoredCount,
    checkpoints: [...input.checkpoints],
  };
}

/**
 * Read a file the poster may read but must not be able to write: a regular
 * file (never a symlink), owned by root or this user, not group or other
 * writable. Returns '' when it does not exist.
 */
export async function readAnchorFile(path: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new GitHubAppError('audit_anchor_invalid');
  }
  try {
    const stats = await handle.stat();
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (
      !stats.isFile() ||
      (stats.mode & 0o022) !== 0 ||
      !(stats.uid === 0 || (uid !== null && stats.uid === uid)) ||
      stats.size > AUDIT_ANCHOR_FILE_MAX_BYTES
    )
      throw new GitHubAppError('audit_anchor_invalid');
    const text = (await handle.readFile()).toString('utf8');
    return text;
  } finally {
    await handle.close();
  }
}

/** Read the log and the anchor files and verify them together. */
export async function readAnchoredAudit(
  logPath: string,
  anchor: AuditAnchorConfig,
): Promise<Extract<AnchoredAuditCheck, { ok: true }>> {
  const logText = await readAuditLogText(logPath);
  const checkpoints = parseCheckpoints(
    await readAnchorFile(anchor.checkpointsPath),
    anchor.publicKeyPem,
  );
  const prunedText = await readAnchorFile(anchor.prunedPath);
  const pruned = prunedText === '' ? null : parsePrunedRecord(prunedText);
  const check = verifyAnchoredAudit({
    logText,
    checkpoints,
    pruned,
    now: (anchor.now ?? (() => new Date()))(),
    retentionDays: anchor.retentionDays,
  });
  if (!check.ok) throw new GitHubAppError(`audit_log_${check.reason}`);
  return check;
}

/** Append one entry to a log that verified against its anchors. */
export async function appendAnchoredAuditEntry(
  logPath: string,
  fields: LaptopAuditFields,
  anchor: AuditAnchorConfig,
): Promise<string> {
  const { head } = await readAnchoredAudit(logPath, anchor);
  const { line, hash } = encodeAuditLine(head, fields);
  await appendPrivateFile(logPath, Buffer.from(line, 'utf8'));
  return hash;
}

/**
 * The next checkpoint candidate for the current verified log. Run as the
 * poster user (it can read the log); the owner reviews it and signs it with
 * signCheckpoint in the owner's own terminal. Throws audit_log_empty for an
 * empty log and audit_checkpoint_current when the newest checkpoint already
 * covers every entry.
 */
export async function emitCheckpointCandidate(
  logPath: string,
  anchor: AuditAnchorConfig,
): Promise<AuditCheckpointBody> {
  const check = await readAnchoredAudit(logPath, anchor);
  if (check.totalCount === 0) throw new GitHubAppError('audit_log_empty');
  const previous = check.checkpoints.at(-1) ?? null;
  if (previous !== null && previous.count >= check.totalCount)
    throw new GitHubAppError('audit_checkpoint_current');
  return buildCheckpointBody({
    count: check.totalCount,
    head: check.head,
    createdAt: (anchor.now ?? (() => new Date()))(),
    previous,
    publicKey: loadPublicKey(anchor.publicKeyPem),
  });
}

/**
 * Owner side: sign a candidate and append it to the checkpoint file. The
 * candidate must continue the existing chain exactly (previous checkpoint
 * hash, a higher count, the owner key id), so a stale or foreign candidate is
 * refused. The checkpoint file is created 0644 and must stay writable only
 * by its owner.
 */
export async function appendSignedCheckpoint(input: {
  checkpointsPath: string;
  candidate: AuditCheckpointBody;
  privateKey: KeyObject;
  publicKeyPem: string;
}): Promise<AuditCheckpoint> {
  const existing = parseCheckpoints(
    await readAnchorFile(input.checkpointsPath),
    input.publicKeyPem,
  );
  const previous = existing.at(-1) ?? null;
  const candidate = input.candidate;
  const expected = buildCheckpointBody({
    count: candidate.count,
    head: candidate.head,
    createdAt: new Date(candidate.createdAt),
    previous,
    publicKey: loadPublicKey(input.publicKeyPem),
  });
  if (
    canonicalJson(expected) !== canonicalJson(candidate) ||
    (previous !== null && candidate.count <= previous.count)
  )
    throw new GitHubAppError('audit_checkpoint_not_continuing');
  const checkpoint = signCheckpoint(candidate, input.privateKey);
  await appendFile(input.checkpointsPath, checkpointLine(checkpoint), { mode: 0o644 });
  return checkpoint;
}

export type AuditPruneResult =
  | { status: 'nothing_to_prune'; totalCount: number; baseCount: number }
  | {
      status: 'dry_run' | 'pruned';
      dropped: number;
      retained: number;
      checkpointCount: number;
      totalCount: number;
    };

/**
 * Drop entries older than the retention period. Only entries covered by a
 * signed checkpoint that is itself older than the retention period are
 * dropped, so the retained log still verifies and nothing recent can be
 * removed this way. The prune record is written before the log is
 * rewritten; a crash between the two leaves a log that still verifies (a
 * prune record naming a checkpoint, over a log that still starts at the
 * genesis sentinel). Run as the poster user while holding the poster lock.
 */
export async function pruneAuditLog(input: {
  logPath: string;
  anchor: AuditAnchorConfig;
  apply: boolean;
}): Promise<AuditPruneResult> {
  const { anchor } = input;
  const now = (anchor.now ?? (() => new Date()))();
  const retentionMs = (anchor.retentionDays ?? AUDIT_RETENTION_DAYS) * DAY_MS;
  const check = await readAnchoredAudit(input.logPath, anchor);
  const eligible = check.checkpoints.filter(
    (checkpoint) =>
      checkpoint.count > check.baseCount &&
      now.getTime() - Date.parse(checkpoint.createdAt) >= retentionMs,
  );
  const target = eligible.at(-1);
  if (target === undefined)
    return {
      status: 'nothing_to_prune',
      totalCount: check.totalCount,
      baseCount: check.baseCount,
    };
  const dropped = target.count - check.baseCount;
  const retained = check.entries.slice(dropped);
  const result = {
    dropped,
    retained: retained.length,
    checkpointCount: target.count,
    totalCount: check.totalCount,
  };
  if (!input.apply) return { status: 'dry_run', ...result };
  const record: AuditPrunedRecord = {
    version: AUDIT_CHECKPOINT_VERSION,
    kind: 'audit_pruned',
    count: target.count,
    head: target.head,
    checkpointSha256: checkpointHash(target),
    prunedAt: now.toISOString(),
  };
  await writeFileAtomic(anchor.prunedPath, encodePrunedRecord(record));
  const text = retained.map((entry) => `${canonicalJson(entry)}\n`).join('');
  await writeFileAtomic(input.logPath, Buffer.from(text, 'utf8'));
  // The rewritten log must verify against the same anchors before this returns.
  await readAnchoredAudit(input.logPath, anchor);
  return { status: 'pruned', ...result };
}
