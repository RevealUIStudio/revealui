import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { GitHubAppError } from '../github-app.js';
import { isAuditCode } from './audit-log.js';
import { canonicalJson } from './manifest.js';
import { readPrivateFile, writeFileAtomic } from './private-file.js';
import { LAPTOP_REVIEW_EVENTS, type LaptopReviewEvent } from './review-body.js';
import { isSpoolEntryName } from './spool.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './strict-json.js';
import { isObjectIdShape, isPositiveDecimal } from './text-shape.js';
import { LAPTOP_VERDICTS, type LaptopVerdict } from './verdict.js';

/**
 * The local review round counter (plan section 11, L1). State is keyed by
 * repository and pull request in the poster's own state directory and is
 * never read from pull request content. After MAX_REQUEST_CHANGES_ROUNDS
 * change requests on one pull request the poster posts nothing more there
 * and escalates to the owner. A round is reserved (written to disk) before
 * the post, so a crash mid-post can only over count: a reserved entry that
 * never settled blocks further posts on that head and escalates, because the
 * poster cannot know whether GitHub took the review. If the state is lost,
 * the count of the reviewer's own CHANGES_REQUESTED reviews on GitHub raises
 * a floor that can only go up, never down.
 */
export const ROUND_STATE_VERSION = 1;
export const MAX_REQUEST_CHANGES_ROUNDS = 2;
/** More entries than this on one pull request is not a normal fix loop. */
export const MAX_ROUND_ENTRIES = 32;
export const ROUND_STATE_MAX_BYTES = 256 * 1024;
export const ROUNDS_DIRECTORY = 'rounds';

export const ROUND_ENTRY_STATUSES = ['reserved', 'posted', 'aborted'] as const;
export type RoundEntryStatus = (typeof ROUND_ENTRY_STATUSES)[number];

export interface LaptopRoundEntry {
  headSha: string;
  baseSha: string;
  verdict: LaptopVerdict;
  event: LaptopReviewEvent;
  status: RoundEntryStatus;
  /** Change request round this entry is (1, 2), or 0 for other events. */
  round: number;
  reviewId: number | null;
  /** Precheck rule ids that fired, for the owner summary. */
  rules: string[];
}

export interface LaptopRoundState {
  version: typeof ROUND_STATE_VERSION;
  repository: string;
  pullRequest: number;
  /** Highest count of the reviewer's own change requests seen on GitHub. */
  remoteFloor: number;
  /** Set once; the poster never posts on this pull request again. */
  escalation: string | null;
  entries: LaptopRoundEntry[];
}

const STATE_KEYS = [
  'version',
  'repository',
  'pullRequest',
  'remoteFloor',
  'escalation',
  'entries',
] as const;
const ENTRY_KEYS = [
  'headSha',
  'baseSha',
  'verdict',
  'event',
  'status',
  'round',
  'reviewId',
  'rules',
] as const;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isEntry(value: unknown): value is LaptopRoundEntry {
  if (!(isJsonObject(value) && hasExactKeys(value, ENTRY_KEYS))) return false;
  return (
    isObjectIdShape(value.headSha) &&
    isObjectIdShape(value.baseSha) &&
    LAPTOP_VERDICTS.some((verdict) => verdict === value.verdict) &&
    LAPTOP_REVIEW_EVENTS.some((event) => event === value.event) &&
    ROUND_ENTRY_STATUSES.some((status) => status === value.status) &&
    isCount(value.round) &&
    value.round <= MAX_ROUND_ENTRIES &&
    (value.reviewId === null || (isCount(value.reviewId) && value.reviewId > 0)) &&
    (value.status === 'posted') === (value.reviewId !== null) &&
    Array.isArray(value.rules) &&
    value.rules.every(isAuditCode)
  );
}

export function emptyRoundState(repository: string, pullRequest: number): LaptopRoundState {
  return {
    version: ROUND_STATE_VERSION,
    repository,
    pullRequest,
    remoteFloor: 0,
    escalation: null,
    entries: [],
  };
}

/** Strict parse bound to one repository and pull request. Any problem throws invalid_round_state. */
export function parseRoundState(
  bytes: Uint8Array,
  repository: string,
  pullRequest: number,
): LaptopRoundState {
  const fail = (): never => {
    throw new GitHubAppError('invalid_round_state');
  };
  const text = Buffer.from(bytes).toString('utf8');
  if (!text.endsWith('\n')) fail();
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text.slice(0, -1));
  } catch {
    fail();
  }
  if (!(isJsonObject(parsed) && hasExactKeys(parsed, STATE_KEYS))) return fail();
  if (canonicalJson(parsed) !== text.slice(0, -1)) fail();
  const { entries } = parsed;
  if (
    parsed.version !== ROUND_STATE_VERSION ||
    parsed.repository !== repository ||
    parsed.pullRequest !== pullRequest ||
    !isCount(parsed.remoteFloor) ||
    !(parsed.escalation === null || isAuditCode(parsed.escalation)) ||
    !Array.isArray(entries) ||
    entries.length > MAX_ROUND_ENTRIES ||
    !entries.every(isEntry)
  )
    fail();
  return parsed as unknown as LaptopRoundState;
}

export function encodeRoundState(state: LaptopRoundState): Buffer {
  return Buffer.from(`${canonicalJson(state)}\n`, 'utf8');
}

/** Change request rounds this poster reserved or posted on the pull request. */
export function localRequestChangesRounds(state: LaptopRoundState): number {
  return state.entries.filter(
    (entry) => entry.event === 'REQUEST_CHANGES' && entry.status !== 'aborted',
  ).length;
}

/** The count that gates posting: the larger of the local count and the GitHub floor. */
export function effectiveRequestChangesRounds(state: LaptopRoundState): number {
  return Math.max(localRequestChangesRounds(state), state.remoteFloor);
}

/** Raise the GitHub floor. It never goes down. */
export function raiseRemoteFloor(state: LaptopRoundState, remoteCount: number): LaptopRoundState {
  if (!isCount(remoteCount)) throw new GitHubAppError('invalid_round_count');
  return { ...state, remoteFloor: Math.max(state.remoteFloor, remoteCount) };
}

export type RoundGate =
  | { allowed: true }
  | {
      allowed: false;
      kind: 'skip' | 'escalate';
      reason:
        | 'already_escalated'
        | 'already_posted'
        | 'post_outcome_unknown'
        | 'round_limit_reached'
        | 'round_state_full';
    };

/**
 * May the poster post on this head now? Escalated pull requests, a head that
 * already has a posted review, a head with an unsettled reservation, the
 * round limit and a full state all stop it.
 */
export function roundGate(state: LaptopRoundState, headSha: string): RoundGate {
  if (state.escalation !== null)
    return { allowed: false, kind: 'skip', reason: 'already_escalated' };
  const forHead = state.entries.filter((entry) => entry.headSha === headSha);
  if (forHead.some((entry) => entry.status === 'posted'))
    return { allowed: false, kind: 'skip', reason: 'already_posted' };
  if (forHead.some((entry) => entry.status === 'reserved'))
    return { allowed: false, kind: 'escalate', reason: 'post_outcome_unknown' };
  if (effectiveRequestChangesRounds(state) >= MAX_REQUEST_CHANGES_ROUNDS)
    return { allowed: false, kind: 'escalate', reason: 'round_limit_reached' };
  if (state.entries.length >= MAX_ROUND_ENTRIES)
    return { allowed: false, kind: 'escalate', reason: 'round_state_full' };
  return { allowed: true };
}

/** Add a reserved entry. REQUEST_CHANGES gets the next round number. */
export function reserveRound(
  state: LaptopRoundState,
  entry: Omit<LaptopRoundEntry, 'status' | 'round' | 'reviewId'>,
): { state: LaptopRoundState; round: number } {
  const gate = roundGate(state, entry.headSha);
  if (!gate.allowed) throw new GitHubAppError(gate.reason);
  const round = entry.event === 'REQUEST_CHANGES' ? effectiveRequestChangesRounds(state) + 1 : 0;
  const reserved: LaptopRoundEntry = { ...entry, status: 'reserved', round, reviewId: null };
  return { state: { ...state, entries: [...state.entries, reserved] }, round };
}

/** Settle the reserved entry for this head as posted (with the review id) or aborted. */
export function settleRound(
  state: LaptopRoundState,
  headSha: string,
  outcome: { status: 'posted'; reviewId: number } | { status: 'aborted' },
): LaptopRoundState {
  const index = state.entries.findIndex(
    (entry) => entry.headSha === headSha && entry.status === 'reserved',
  );
  if (index === -1) throw new GitHubAppError('round_not_reserved');
  const entries = [...state.entries];
  const current = entries[index] as LaptopRoundEntry;
  entries[index] =
    outcome.status === 'posted'
      ? { ...current, status: 'posted', reviewId: outcome.reviewId }
      : { ...current, status: 'aborted', reviewId: null };
  return { ...state, entries };
}

export function escalateRound(state: LaptopRoundState, reason: string): LaptopRoundState {
  if (!isAuditCode(reason)) throw new GitHubAppError('invalid_round_state');
  return state.escalation === null ? { ...state, escalation: reason } : state;
}

/** File name: owner-name-pullRequest.json, from checked parts only. */
export function roundStateFileName(repository: string, pullRequest: number): string {
  const parts = repository.split('/');
  const name = `${repository.replace('/', '-')}-${pullRequest}-${'0'.repeat(40)}`;
  if (
    parts.length !== 2 ||
    parts.some((part) => part.split('.').every((piece) => piece === '')) ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest <= 0 ||
    !isSpoolEntryName(name)
  )
    throw new GitHubAppError('invalid_round_state');
  return `${repository.replace('/', '-')}-${pullRequest}.json`;
}

export function roundStatePath(stateRoot: string, repository: string, pullRequest: number): string {
  return join(stateRoot, ROUNDS_DIRECTORY, roundStateFileName(repository, pullRequest));
}

/** The state and whether its file existed. A missing file is an empty state, flagged. */
export async function loadRoundStateChecked(
  stateRoot: string,
  repository: string,
  pullRequest: number,
): Promise<{ state: LaptopRoundState; existed: boolean }> {
  const bytes = await readPrivateFile(
    roundStatePath(stateRoot, repository, pullRequest),
    ROUND_STATE_MAX_BYTES,
  );
  return bytes === null
    ? { state: emptyRoundState(repository, pullRequest), existed: false }
    : { state: parseRoundState(bytes, repository, pullRequest), existed: true };
}

export async function loadRoundState(
  stateRoot: string,
  repository: string,
  pullRequest: number,
): Promise<LaptopRoundState> {
  return (await loadRoundStateChecked(stateRoot, repository, pullRequest)).state;
}

export async function saveRoundState(stateRoot: string, state: LaptopRoundState): Promise<void> {
  // Round trip through the parser so a bad state is never written.
  const bytes = encodeRoundState(state);
  parseRoundState(bytes, state.repository, state.pullRequest);
  await writeFileAtomic(roundStatePath(stateRoot, state.repository, state.pullRequest), bytes);
}

/** Every round state in the directory for one repository, sorted by pull request. */
export async function listRoundStates(
  stateRoot: string,
  repository: string,
): Promise<LaptopRoundState[]> {
  const prefix = `${repository.replace('/', '-')}-`;
  let names: string[];
  try {
    names = await readdir(join(stateRoot, ROUNDS_DIRECTORY));
  } catch {
    return [];
  }
  const states: LaptopRoundState[] = [];
  for (const name of names) {
    if (!(name.startsWith(prefix) && name.endsWith('.json'))) continue;
    const number = name.slice(prefix.length, -'.json'.length);
    if (!isPositiveDecimal(number)) continue;
    states.push(await loadRoundState(stateRoot, repository, Number(number)));
  }
  return states.sort((left, right) => left.pullRequest - right.pullRequest);
}
