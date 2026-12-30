import { GitHubAppError } from '../github-app.js';
import { canonicalJson, sha256Hex } from './manifest.js';
import { appendPrivateFile, readPrivateFile } from './private-file.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './strict-json.js';
import { isObjectIdShape, isSha256Hex } from './text-shape.js';

/**
 * The poster's append-only audit log (plan section 12, A1 and A2): one JSON
 * line per poster decision, hash chained. Each line carries prev, the hash of
 * the line before it (a genesis sentinel of 64 zeros for the first line), and
 * hash, the sha256 of prev, a newline and the canonical JSON of the line's
 * fields. Editing, removing or reordering any line breaks the chain from
 * that point. Removing whole lines from the end does NOT break an
 * unanchored chain, and the chain is unkeyed, so on its own it is tamper
 * evident against accident only (Security P3-1 and P3-2 from #3229).
 * audit-anchor.ts adds owner signed checkpoints, kept where the poster user
 * cannot write, that detect truncation back to the last checkpoint and make
 * a rebuilt chain fail to match. Fields are code values only: never a secret, token,
 * key, diff, file text, model text, finding text, title, branch or name.
 */
export const AUDIT_LOG_VERSION = 1;
export const AUDIT_GENESIS = '0'.repeat(64);
/** A chain longer than this is refused rather than read; rotate by owner action. */
export const AUDIT_LOG_MAX_BYTES = 32 * 1024 * 1024;
const MAX_CODE_CHARS = 64;
const MAX_LIST_ITEMS = 64;

export const AUDIT_OUTCOMES = ['posted', 'skipped', 'escalated', 'post_failed', 'error'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface LaptopAuditFields {
  version: typeof AUDIT_LOG_VERSION;
  time: string;
  repository: string;
  pullRequest: number;
  headSha: string;
  baseSha: string;
  manifestSha256: string;
  model: string | null;
  promptVersion: string | null;
  bodyVersion: number;
  verdict: string | null;
  event: string | null;
  qualified: boolean | null;
  findingCount: number;
  rules: string[];
  codes: string[];
  round: number;
  reviewId: number | null;
  outcome: AuditOutcome;
  reason: string | null;
}

export interface LaptopAuditEntry extends LaptopAuditFields {
  prev: string;
  hash: string;
}

const FIELD_KEYS = [
  'version',
  'time',
  'repository',
  'pullRequest',
  'headSha',
  'baseSha',
  'manifestSha256',
  'model',
  'promptVersion',
  'bodyVersion',
  'verdict',
  'event',
  'qualified',
  'findingCount',
  'rules',
  'codes',
  'round',
  'reviewId',
  'outcome',
  'reason',
] as const;
const ENTRY_KEYS = [...FIELD_KEYS, 'prev', 'hash'] as const;

/** Lower case ASCII letters, digits and underscore: machine codes and rule ids only. */
export function isAuditCode(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CODE_CHARS)
    return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const ok = (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x5f;
    if (!ok) return false;
  }
  return true;
}

/** ASCII letters, digits, dot, underscore, hyphen and one slash: owner/name. */
function isRepositoryName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 200) return false;
  const parts = value.split('/');
  return (
    parts.length === 2 &&
    parts.every((part) => {
      if (part.length === 0) return false;
      for (let index = 0; index < part.length; index++) {
        const code = part.charCodeAt(index);
        const ok =
          (code >= 0x61 && code <= 0x7a) ||
          (code >= 0x41 && code <= 0x5a) ||
          (code >= 0x30 && code <= 0x39) ||
          code === 0x2e ||
          code === 0x5f ||
          code === 0x2d;
        if (!ok) return false;
      }
      return true;
    })
  );
}

/** Model ids and prompt versions: ASCII letters, digits, dot, underscore, hyphen. */
function isIdentifier(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const ok =
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x2e ||
      code === 0x5f ||
      code === 0x2d;
    if (!ok) return false;
  }
  return true;
}

/** An ISO 8601 UTC time as Date.prototype.toISOString writes it. */
function isIsoTime(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24 || !value.endsWith('Z')) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCodeList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_LIST_ITEMS && value.every(isAuditCode);
}

/** True when every field has the allowed shape. Nothing free form can pass. */
export function isValidAuditFields(value: unknown): value is LaptopAuditFields {
  if (!(isJsonObject(value) && hasExactKeys(value, FIELD_KEYS))) return false;
  const v = value;
  return (
    v.version === AUDIT_LOG_VERSION &&
    isIsoTime(v.time) &&
    isRepositoryName(v.repository) &&
    isCount(v.pullRequest) &&
    (v.pullRequest as number) > 0 &&
    isObjectIdShape(v.headSha) &&
    isObjectIdShape(v.baseSha) &&
    isSha256Hex(v.manifestSha256) &&
    (v.model === null || isIdentifier(v.model)) &&
    (v.promptVersion === null || isIdentifier(v.promptVersion)) &&
    isCount(v.bodyVersion) &&
    (v.verdict === null || isAuditCodeUpper(v.verdict)) &&
    (v.event === null || isAuditCodeUpper(v.event)) &&
    (v.qualified === null || typeof v.qualified === 'boolean') &&
    isCount(v.findingCount) &&
    isCodeList(v.rules) &&
    isCodeList(v.codes) &&
    isCount(v.round) &&
    (v.reviewId === null || (isCount(v.reviewId) && (v.reviewId as number) > 0)) &&
    AUDIT_OUTCOMES.some((outcome) => outcome === v.outcome) &&
    (v.reason === null || isAuditCode(v.reason))
  );
}

/** Upper case verdict and event names such as REQUEST_CHANGES. */
function isAuditCodeUpper(value: unknown): value is string {
  return (
    typeof value === 'string' && isAuditCode(value.toLowerCase()) && value === value.toUpperCase()
  );
}

/** The hash of one line: sha256 of prev, a newline and the canonical fields. */
export function auditEntryHash(prev: string, fields: LaptopAuditFields): string {
  return sha256Hex(`${prev}\n${canonicalJson(fields)}`);
}

function fieldsOf(entry: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of FIELD_KEYS) fields[key] = entry[key];
  return fields;
}

/** Encode one line chained to prev. Throws invalid_audit_entry on any bad field. */
export function encodeAuditLine(
  prev: string,
  fields: LaptopAuditFields,
): { line: string; hash: string } {
  if (!(isSha256Hex(prev) && isValidAuditFields(fields)))
    throw new GitHubAppError('invalid_audit_entry');
  const hash = auditEntryHash(prev, fields);
  return { line: `${canonicalJson({ ...fields, prev, hash })}\n`, hash };
}

export interface AuditChainBase {
  /** Hash of the last entry before the first retained line (the genesis sentinel when none). */
  head: string;
  /** How many entries came before the first retained line. */
  count: number;
}

export const AUDIT_CHAIN_GENESIS_BASE: AuditChainBase = Object.freeze({
  head: AUDIT_GENESIS,
  count: 0,
});

export type AuditChainCheck =
  | {
      ok: true;
      /** Hash of the last line (the base head for an empty log). */
      head: string;
      /** Lines in this text, not counting entries pruned before it. */
      count: number;
      /** Entry hash of each line, in order. */
      hashes: string[];
      /** The verified entries, in order. */
      entries: LaptopAuditEntry[];
    }
  | { ok: false; line: number; reason: AuditChainBreak };

export type AuditChainBreak =
  | 'bad_prev'
  | 'bad_hash'
  | 'bad_fields'
  | 'not_canonical'
  | 'not_json'
  | 'partial_line';

/**
 * Verify a whole log. Every line must be complete (end with a newline),
 * strict canonical JSON with exactly the entry keys and valid fields, chain
 * to the line before it (or to the genesis sentinel) and carry the right
 * hash. Returns the head hash (the base head for an empty log). The first
 * line chains to base.head, the genesis sentinel unless a signed checkpoint
 * pruned the older lines (audit-anchor.ts).
 */
export function verifyAuditChain(
  text: string,
  base: AuditChainBase = AUDIT_CHAIN_GENESIS_BASE,
): AuditChainCheck {
  if (text.length === 0) return { ok: true, head: base.head, count: 0, hashes: [], entries: [] };
  if (!text.endsWith('\n'))
    return { ok: false, line: text.split('\n').length, reason: 'partial_line' };
  const lines = text.slice(0, -1).split('\n');
  let prev = base.head;
  const hashes: string[] = [];
  const entries: LaptopAuditEntry[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const number = index + 1;
    let parsed: unknown;
    try {
      parsed = parseStrictJson(line);
    } catch {
      return { ok: false, line: number, reason: 'not_json' };
    }
    if (!(isJsonObject(parsed) && hasExactKeys(parsed, ENTRY_KEYS)))
      return { ok: false, line: number, reason: 'bad_fields' };
    if (canonicalJson(parsed) !== line) return { ok: false, line: number, reason: 'not_canonical' };
    const fields = fieldsOf(parsed);
    if (!isValidAuditFields(fields)) return { ok: false, line: number, reason: 'bad_fields' };
    if (parsed.prev !== prev) return { ok: false, line: number, reason: 'bad_prev' };
    if (parsed.hash !== auditEntryHash(prev, fields))
      return { ok: false, line: number, reason: 'bad_hash' };
    prev = parsed.hash;
    hashes.push(parsed.hash);
    entries.push(parsed as unknown as LaptopAuditEntry);
  }
  return { ok: true, head: prev, count: lines.length, hashes, entries };
}

/** The log file as text, or '' when it does not exist. Throws audit_log_chain_broken on bytes that are not UTF-8. */
export async function readAuditLogText(path: string): Promise<string> {
  const bytes = await readPrivateFile(path, AUDIT_LOG_MAX_BYTES);
  const text = bytes === null ? '' : bytes.toString('utf8');
  if (bytes !== null && !Buffer.from(text, 'utf8').equals(bytes))
    throw new GitHubAppError('audit_log_chain_broken');
  return text;
}

/** Read and verify the log file. Throws audit_log_chain_broken on any break. */
export async function readAuditChainHead(path: string): Promise<{ head: string; count: number }> {
  const check = verifyAuditChain(await readAuditLogText(path));
  if (!check.ok) throw new GitHubAppError('audit_log_chain_broken');
  return { head: check.head, count: check.count };
}

/**
 * Append one entry. The whole chain is verified first, so a broken log is
 * never extended; the caller holds the poster lock, so no other writer can
 * interleave. Returns the new head hash.
 */
export async function appendAuditEntry(path: string, fields: LaptopAuditFields): Promise<string> {
  const { head } = await readAuditChainHead(path);
  const { line, hash } = encodeAuditLine(head, fields);
  await appendPrivateFile(path, Buffer.from(line, 'utf8'));
  return hash;
}
