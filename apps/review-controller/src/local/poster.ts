import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { type GitHubAppClient, GitHubAppError } from '../github-app.js';
import { type ReviewerMode, readReviewerMode } from '../review-model.js';
import { readCommittedReviewerMode } from '../reviewer-mode-lock.js';
import {
  type AuditAnchorConfig,
  appendAnchoredAuditEntry,
  readAnchoredAudit,
} from './audit-anchor.js';
import {
  AUDIT_LOG_VERSION,
  appendAuditEntry,
  isAuditCode,
  type LaptopAuditEntry,
  type LaptopAuditFields,
  readAuditLogText,
  verifyAuditChain,
} from './audit-log.js';
import { LAPTOP_REVIEW_BASE_REF, LAPTOP_REVIEW_REPOSITORY, readVerifiedBlob } from './fetcher.js';
import type { LaptopReviewerConfig } from './laptop-config.js';
import type { LaptopReviewManifest } from './manifest.js';
import { sha256Hex } from './manifest.js';
import {
  isLaptopModelId,
  laptopSystemPrompt,
  laptopVerdictFromRecord,
  MODEL_RECORD_FILE,
  parseLaptopModelRecord,
} from './model-stage.js';
import { ensurePrivateDirectory, withExclusiveLock } from './private-file.js';
import { decideLaptopReview, type LaptopReviewDecision } from './qualification.js';
import { readyToSignFromStates, writeReadyToSign } from './ready-to-sign.js';
import {
  buildLaptopReviewBody,
  LAPTOP_REVIEW_BODY_VERSION,
  type LaptopReviewBinding,
  type LaptopReviewEvent,
} from './review-body.js';
import {
  escalateRound,
  listRoundStates,
  loadRoundStateChecked,
  ROUNDS_DIRECTORY,
  raiseRemoteFloor,
  reserveRound,
  roundGate,
  saveRoundState,
  settleRound,
} from './rounds.js';
import { readLaptopReviewInput, spoolEntryName } from './spool.js';
import { isObjectIdShape } from './text-shape.js';
import { type LaptopVerdictResult, manifestPaths } from './verdict.js';

/**
 * The laptop poster (plan sections 7, 11 and 12). It reads one verified
 * spool entry, the model stage's model.json, the committed reviewer mode and
 * the qualification pin, and posts at most one pull request review for that
 * exact head through LaptopPosterClient. It never pushes, merges, labels,
 * dismisses, comments on issues, writes receipts or signs anything.
 *
 * Fail closed throughout. Nothing is posted unless all of these hold, in
 * this order:
 * - REVEALFLEET_REVIEWER_MODE is laptop (checked before the client exists);
 * - the audit log chain verifies and the poster lock is free;
 * - the local round state allows a post on this head (no escalation, no
 *   posted or unsettled review for the head, under the round limit);
 * - a fresh read shows the pull request open, not a draft, same repository,
 *   into test, with the manifest's exact head and base (the manifest is a
 *   function of those two commits, so they pin it);
 * - the committed mode file at the base commit names laptop;
 * - the GitHub count of the reviewer's own change requests is under the limit;
 * - model.json exists and names the expected model and prompt version;
 * - the event comes only from decideLaptopReview (Security P2-2), so APPROVE
 *   needs the pinned qualification;
 * - the body passes the builder's final assertion.
 * The round is then reserved on disk, and right before the post the mode
 * file at the base, the environment mode and the pull request head and base
 * are read again (post-time recheck). Every decision is written to the hash
 * chained audit log, and READY-TO-SIGN.md is regenerated after a post or an
 * escalation.
 */
export const POSTER_LOCK_FILE = 'poster.lock';
export const AUDIT_LOG_FILE = 'audit.jsonl';
const MODEL_RECORD_MAX_BYTES = 256 * 1024;

export interface LaptopPullRequestState {
  state: string;
  draft: boolean;
  headSha: string;
  baseSha: string;
  baseRef: string;
  headRepository: string;
  baseRepository: string;
  headIsFork: boolean;
}

/** The only GitHub surface the poster has. One write: submitReview. */
export interface LaptopPosterClient {
  readPullRequest(pullRequest: number): Promise<LaptopPullRequestState>;
  /** The committed reviewer mode at one exact commit (reviewer-mode-lock.ts). */
  committedModeAt(commitSha: string): Promise<ReviewerMode>;
  /** How many CHANGES_REQUESTED reviews this reviewer identity has on the pull request. */
  countOwnChangeRequests(pullRequest: number): Promise<number>;
  submitReview(input: {
    pullRequest: number;
    commitId: string;
    event: LaptopReviewEvent;
    body: string;
  }): Promise<number>;
}

export type LaptopPostSkipReason =
  | 'already_escalated'
  | 'already_posted'
  | 'mode_lock_not_laptop'
  | 'mode_lock_unreadable'
  | 'model_output_not_ready'
  | 'model_record_identity_mismatch'
  | 'pull_request_changed_during_review'
  | 'pull_request_not_reviewable'
  | 'pull_request_unreadable'
  | 'round_count_unreadable';

export type LaptopPostEscalation =
  | 'fix_round_touches_gated_path'
  | 'post_outcome_unknown'
  | 'round_limit_reached'
  | 'round_state_full'
  | 'round_state_lost';

export type LaptopPostRun =
  | { status: 'not_laptop_mode'; mode: ReviewerMode }
  | { status: 'skipped'; reason: LaptopPostSkipReason }
  | { status: 'escalated'; reason: LaptopPostEscalation }
  | { status: 'post_failed'; reason: string }
  | { status: 'posted'; event: LaptopReviewEvent; reviewId: number; round: number };

export interface LaptopPosterInput {
  env: Readonly<Record<string, string | undefined>>;
  /** The spool input entry written by the fetcher. */
  inputDirectory: string;
  /** The model stage's out root; model.json is read from out/<entry>/. */
  outRoot: string;
  /** The poster's private state root (rounds, audit log, ready). */
  stateRoot: string;
  config: LaptopReviewerConfig;
  /** The model id this laptop is configured to use. model.json must name it. */
  boundModel: string;
  /** Bytes of the qualification record, or null. Pinned by config.qualificationSha256. */
  qualificationBytes: Uint8Array | null;
  /** Public adversarial fixture ids at the installed commit. */
  publicFixtureIds: readonly string[];
  client: () => LaptopPosterClient;
  now?: () => Date;
  /**
   * Owner signed audit checkpoints (audit-anchor.ts). When set, the audit log
   * must verify against them (no truncation behind a checkpoint, no rebuilt
   * chain) before anything is posted or appended. The installed units always
   * set it; it is optional only so the poster stays usable in unit tests.
   */
  auditAnchor?: AuditAnchorConfig;
}

class PosterStop extends Error {
  constructor(readonly result: Extract<LaptopPostRun, { status: 'skipped' | 'escalated' }>) {
    super(result.reason);
  }
}

function errorCode(error: unknown): string {
  if (error instanceof GitHubAppError && isAuditCode(error.code)) return error.code;
  return 'internal_error';
}

/** model.json bytes, or null when the stage has not written it. Never follows a symlink. */
async function readModelRecordBytes(path: string): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new GitHubAppError('model_record_unreadable');
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MODEL_RECORD_MAX_BYTES)
      throw new GitHubAppError('model_record_unreadable');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function pullRequestMatches(
  live: LaptopPullRequestState,
  manifest: LaptopReviewManifest,
): LaptopPostSkipReason | null {
  if (
    live.state !== 'open' ||
    live.draft !== false ||
    live.headIsFork !== false ||
    live.headRepository !== LAPTOP_REVIEW_REPOSITORY ||
    live.baseRepository !== LAPTOP_REVIEW_REPOSITORY ||
    live.baseRef !== LAPTOP_REVIEW_BASE_REF
  )
    return 'pull_request_not_reviewable';
  if (live.headSha !== manifest.headSha || live.baseSha !== manifest.baseSha)
    return 'pull_request_changed_during_review';
  return null;
}

/** A fresh read of the pull request that never throws: a read error is a skip reason, not a crash. */
async function recheckPullRequest(
  client: LaptopPosterClient,
  pullRequest: number,
  manifest: LaptopReviewManifest,
): Promise<LaptopPostSkipReason | null> {
  let live: LaptopPullRequestState;
  try {
    live = await client.readPullRequest(pullRequest);
  } catch {
    return 'pull_request_unreadable';
  }
  return pullRequestMatches(live, manifest);
}

/** Posted, failed or escalated audit lines for one pull request: proof that round state once existed. */
function auditShowsEarlierActivity(
  entries: readonly LaptopAuditEntry[],
  repository: string,
  pullRequest: number,
): boolean {
  return entries.some(
    (entry) =>
      entry.repository === repository &&
      entry.pullRequest === pullRequest &&
      (entry.outcome === 'posted' ||
        entry.outcome === 'post_failed' ||
        entry.outcome === 'escalated'),
  );
}

async function modeAtBase(
  client: LaptopPosterClient,
  baseSha: string,
): Promise<LaptopPostSkipReason | null> {
  let mode: ReviewerMode;
  try {
    mode = await client.committedModeAt(baseSha);
  } catch {
    return 'mode_lock_unreadable';
  }
  return mode === 'laptop' ? null : 'mode_lock_not_laptop';
}

export async function runLaptopPoster(input: LaptopPosterInput): Promise<LaptopPostRun> {
  const mode = readReviewerMode(input.env);
  if (mode !== 'laptop') return { status: 'not_laptop_mode', mode };
  const { stateRoot, outRoot, config } = input;
  if (!(isAbsolute(stateRoot) && isAbsolute(outRoot)))
    throw new GitHubAppError('invalid_poster_paths');
  if (!isLaptopModelId(input.boundModel)) throw new GitHubAppError('invalid_model_configuration');
  const now = input.now ?? (() => new Date());

  const read = await readLaptopReviewInput(input.inputDirectory, LAPTOP_REVIEW_REPOSITORY);
  const { manifest, manifestSha256 } = read;
  const { repository, pullRequest } = manifest;
  if (!(isObjectIdShape(manifest.headSha) && isObjectIdShape(manifest.baseSha)))
    throw new GitHubAppError('invalid_laptop_manifest');

  await ensurePrivateDirectory(stateRoot);
  await ensurePrivateDirectory(join(stateRoot, ROUNDS_DIRECTORY));
  const auditPath = join(stateRoot, AUDIT_LOG_FILE);

  return withExclusiveLock(join(stateRoot, POSTER_LOCK_FILE), async () => {
    // Refuse to do anything on top of a broken audit chain, or one that no
    // longer matches the owner's signed checkpoints.
    let auditEntries: readonly LaptopAuditEntry[];
    if (input.auditAnchor !== undefined) {
      auditEntries = (await readAnchoredAudit(auditPath, input.auditAnchor)).entries;
    } else {
      const check = verifyAuditChain(await readAuditLogText(auditPath));
      if (!check.ok) throw new GitHubAppError('audit_log_chain_broken');
      auditEntries = check.entries;
    }
    const appendAudit = (fields: LaptopAuditFields): Promise<string> =>
      input.auditAnchor === undefined
        ? appendAuditEntry(auditPath, fields)
        : appendAnchoredAuditEntry(auditPath, fields, input.auditAnchor);

    const loaded = await loadRoundStateChecked(stateRoot, repository, pullRequest);
    let state = loaded.state;
    // A missing state file for a pull request the audit log already acted on
    // means the state was deleted: never post a duplicate review on top of it.
    const roundStateLost =
      !loaded.existed && auditShowsEarlierActivity(auditEntries, repository, pullRequest);
    let verdict: LaptopVerdictResult | null = null;
    let decision: LaptopReviewDecision | null = null;
    let round = 0;

    const audit = async (
      outcome: LaptopAuditFields['outcome'],
      reason: string | null,
      reviewId: number | null = null,
    ): Promise<void> => {
      await appendAudit({
        version: AUDIT_LOG_VERSION,
        time: now().toISOString(),
        repository,
        pullRequest,
        headSha: manifest.headSha,
        baseSha: manifest.baseSha,
        manifestSha256,
        model: input.boundModel,
        promptVersion: config.promptVersion,
        bodyVersion: LAPTOP_REVIEW_BODY_VERSION,
        verdict: verdict?.verdict ?? null,
        event: decision?.event ?? null,
        qualified: decision?.qualified ?? null,
        findingCount: verdict?.findings.length ?? 0,
        rules: verdict ? [...verdict.rules] : [],
        codes: verdict ? verdict.codes.filter(isAuditCode) : [],
        round,
        reviewId,
        outcome,
        reason,
      });
    };
    const refreshReady = async (): Promise<void> => {
      const states = await listRoundStates(stateRoot, repository);
      await writeReadyToSign(stateRoot, {
        repository,
        generatedAt: now(),
        ...readyToSignFromStates(states),
      });
    };
    const escalate = async (reason: LaptopPostEscalation): Promise<never> => {
      state = escalateRound(state, reason);
      await saveRoundState(stateRoot, state);
      await audit('escalated', reason);
      await refreshReady();
      throw new PosterStop({ status: 'escalated', reason });
    };
    const skip = async (reason: LaptopPostSkipReason): Promise<never> => {
      await audit('skipped', reason);
      throw new PosterStop({ status: 'skipped', reason });
    };
    const gate = async (): Promise<void> => {
      const result = roundGate(state, manifest.headSha);
      if (result.allowed) return;
      if (result.kind === 'escalate') await escalate(result.reason as LaptopPostEscalation);
      await skip(result.reason as LaptopPostSkipReason);
    };

    try {
      if (roundStateLost) await escalate('round_state_lost');
      await gate();
      const client = input.client();

      const live = await client.readPullRequest(pullRequest);
      const liveProblem = pullRequestMatches(live, manifest);
      if (liveProblem) await skip(liveProblem);
      const modeProblem = await modeAtBase(client, manifest.baseSha);
      if (modeProblem) await skip(modeProblem);

      let remote: number;
      try {
        remote = await client.countOwnChangeRequests(pullRequest);
      } catch {
        return await skip('round_count_unreadable');
      }
      state = raiseRemoteFloor(state, remote);
      await saveRoundState(stateRoot, state);
      await gate();

      const recordPath = join(outRoot, spoolEntryName(manifest), MODEL_RECORD_FILE);
      const recordBytes = await readModelRecordBytes(recordPath);
      if (recordBytes === null) await skip('model_output_not_ready');
      const bytes = recordBytes as Buffer;
      const expected = { manifest, manifestSha256 };
      let recordIdentityOk = true;
      try {
        const record = parseLaptopModelRecord(bytes, expected);
        recordIdentityOk =
          record.boundModel === input.boundModel && record.promptVersion === config.promptVersion;
      } catch {
        // An unparseable record is invalid output: the verdict below can never be APPROVE.
      }
      if (!recordIdentityOk) await skip('model_record_identity_mismatch');
      verdict = laptopVerdictFromRecord(bytes, expected);

      decision = decideLaptopReview(verdict.verdict, {
        bytes: input.qualificationBytes,
        pinnedSha256: config.qualificationSha256,
        identity: {
          boundModel: input.boundModel,
          promptVersion: config.promptVersion,
          systemSha256: sha256Hex(laptopSystemPrompt()),
        },
        publicFixtureIds: input.publicFixtureIds,
      });
      const binding: LaptopReviewBinding = {
        version: LAPTOP_REVIEW_BODY_VERSION,
        source: 'laptop',
        repository,
        repositoryId: manifest.repositoryId,
        pullRequest,
        headSha: manifest.headSha,
        baseSha: manifest.baseSha,
        manifestSha256,
        promptVersion: config.promptVersion,
        model: input.boundModel,
      };
      const body = buildLaptopReviewBody({
        decision,
        binding,
        verdict,
        changedPaths: manifestPaths(manifest),
      });

      // L2: a fix round that now touches a gated path stops automatic re-review.
      const hadChangeRequest = state.entries.some(
        (entry) => entry.event === 'REQUEST_CHANGES' && entry.status === 'posted',
      );
      if (hadChangeRequest && verdict.verdict === 'NEEDS_HUMAN' && verdict.rules.length > 0)
        await escalate('fix_round_touches_gated_path');

      const reserved = reserveRound(state, {
        headSha: manifest.headSha,
        baseSha: manifest.baseSha,
        verdict: verdict.verdict,
        event: decision.event,
        rules: [...verdict.rules],
      });
      state = reserved.state;
      round = reserved.round;
      await saveRoundState(stateRoot, state);

      // Post-time recheck: environment mode, committed mode at the base, live head and base.
      // A read error here settles the reservation as aborted and posts nothing (Security P3-4 from #3229).
      const recheck =
        (readReviewerMode(input.env) === 'laptop' ? null : 'mode_lock_not_laptop') ??
        (await modeAtBase(client, manifest.baseSha)) ??
        (await recheckPullRequest(client, pullRequest, manifest));
      if (recheck) {
        state = settleRound(state, manifest.headSha, { status: 'aborted' });
        await saveRoundState(stateRoot, state);
        await skip(recheck);
      }

      let reviewId: number;
      try {
        reviewId = await client.submitReview({
          pullRequest,
          commitId: manifest.headSha,
          event: decision.event,
          body,
        });
        if (!Number.isSafeInteger(reviewId) || reviewId <= 0)
          throw new GitHubAppError('invalid_submitted_review_response');
      } catch (error) {
        // The reservation stays unsettled, so the next run escalates instead of reposting.
        const reason = errorCode(error);
        await audit('post_failed', reason);
        return { status: 'post_failed', reason };
      }
      state = settleRound(state, manifest.headSha, { status: 'posted', reviewId });
      await saveRoundState(stateRoot, state);
      await audit('posted', null, reviewId);
      await refreshReady();
      return { status: 'posted', event: decision.event, reviewId, round };
    } catch (error) {
      if (error instanceof PosterStop) return error.result;
      await audit('error', errorCode(error)).catch(() => undefined);
      throw error;
    }
  });
}

/** The fetch side of the GitHub App client the poster adapter needs. */
export type LaptopPosterAppClient = Pick<
  GitHubAppClient,
  | 'getPullRequest'
  | 'listPullRequestReviews'
  | 'getCommitTree'
  | 'getTree'
  | 'getBlob'
  | 'submitPullRequestReview'
>;

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new GitHubAppError('invalid_pull_request_ref');
  return value as Record<string, unknown>;
}

/**
 * LaptopPosterClient over the reviewer GitHub App client (pull requests
 * write, contents read, one repository). The reviewer identity is fixed by
 * the caller and must match every counted and submitted review.
 */
export function laptopPosterGitHubClient(
  app: LaptopPosterAppClient,
  reviewer: { id: number; login: string },
): LaptopPosterClient {
  if (!Number.isSafeInteger(reviewer.id) || reviewer.id <= 0 || reviewer.login.length === 0)
    throw new GitHubAppError('invalid_reviewer_identity');
  return {
    async readPullRequest(pullRequest) {
      const pr = await app.getPullRequest(pullRequest);
      const head = recordOf(pr.head);
      const base = recordOf(pr.base);
      const headRepo = recordOf(head.repo);
      const baseRepo = recordOf(base.repo);
      if (
        typeof pr.state !== 'string' ||
        typeof pr.draft !== 'boolean' ||
        !isObjectIdShape(head.sha) ||
        !isObjectIdShape(base.sha) ||
        typeof base.ref !== 'string' ||
        typeof headRepo.full_name !== 'string' ||
        typeof baseRepo.full_name !== 'string'
      )
        throw new GitHubAppError('invalid_pull_request_response');
      return {
        state: pr.state,
        draft: pr.draft,
        headSha: head.sha,
        baseSha: base.sha,
        baseRef: base.ref,
        headRepository: headRepo.full_name,
        baseRepository: baseRepo.full_name,
        headIsFork: headRepo.fork !== false,
      };
    },
    committedModeAt(commitSha) {
      return readCommittedReviewerMode(app, (entry) => readVerifiedBlob(app, entry), commitSha);
    },
    async countOwnChangeRequests(pullRequest) {
      const reviews = await app.listPullRequestReviews(pullRequest);
      return reviews.filter(
        (review) =>
          review.user.id === reviewer.id &&
          review.user.login === reviewer.login &&
          review.state === 'CHANGES_REQUESTED',
      ).length;
    },
    submitReview({ pullRequest, commitId, event, body }) {
      return app.submitPullRequestReview({
        pullNumber: pullRequest,
        commitId,
        event,
        body,
        reviewer,
      });
    },
  };
}
