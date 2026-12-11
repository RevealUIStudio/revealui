import { GitHubAppClient, GitHubAppError, type OpenPullRequestSummary } from './github-app.js';
import { readVerifiedBlob } from './local/fetcher.js';
import { isAsciiLetterCode, isDigitCode, isPositiveDecimal } from './local/text-shape.js';
import { isModelProviderStopCode } from './model-errors.js';
import { isReviewSizeLimitCode } from './review-limits.js';
import { readReviewerMode, runsCloudReview } from './review-model.js';
import {
  isReviewProviderId,
  isValidReviewModel,
  OPENROUTER_PINNED_MODEL,
  REVIEW_PROVIDER_IDS,
  type ReviewProviderId,
  reviewModelBindingId,
  reviewProviderSpec,
} from './review-provider.js';
import { readCommittedReviewerMode } from './reviewer-mode-lock.js';
import { providerReviewModel, TrustedReviewerWebhookHandler } from './trusted-reviewer.js';

export function isScheduledReviewSweep(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.REVIEW_PULL_REQUEST_NUMBER?.trim() ?? '') === '';
}

export function reviewSweepExitCode(failures: number): number {
  if (!Number.isSafeInteger(failures) || failures < 0) return 1;
  return failures > 0 ? 1 : 0;
}

/** A scheduled sweep skips a pull request with no activity for this many days. */
export const SWEEP_MAX_PULL_REQUEST_AGE_DAYS = 3;
/** Most pull requests one scheduled sweep may send to the model. */
export const SWEEP_MAX_MODEL_REVIEWS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SweepSelection {
  numbers: number[];
  skippedDraft: number;
  skippedIdle: number;
}

/**
 * Pick the pull requests a scheduled sweep may review: ready ones with recent
 * activity, most recently active first. Idle and draft pull requests are still
 * reviewed on demand by the targeted relay run.
 */
export function selectSweepPullRequests(
  pullRequests: readonly OpenPullRequestSummary[],
  nowMs: number,
  maxAgeDays: number = SWEEP_MAX_PULL_REQUEST_AGE_DAYS,
): SweepSelection {
  const cutoff = nowMs - maxAgeDays * DAY_MS;
  let skippedDraft = 0;
  let skippedIdle = 0;
  const kept: OpenPullRequestSummary[] = [];
  for (const pr of pullRequests) {
    if (pr.draft) skippedDraft += 1;
    else if (!(pr.updatedAtMs >= cutoff)) skippedIdle += 1;
    else kept.push(pr);
  }
  kept.sort((left, right) => right.updatedAtMs - left.updatedAtMs || left.number - right.number);
  return { numbers: kept.map((pr) => pr.number), skippedDraft, skippedIdle };
}

export interface SweepModelGate {
  /** True when this run may spend one more model review. Counts the claim. */
  claimModelCall: () => boolean;
}

export async function runTrustedReviewSweep(input: {
  pullRequests: readonly number[];
  scheduled: boolean;
  reviewPullRequest: (number: number, gate: SweepModelGate) => Promise<unknown>;
  /** Cap on model reviews for a scheduled sweep. A targeted run is never capped. */
  maxModelReviews?: number;
  write?: (line: string) => void;
}): Promise<number> {
  const write = input.write ?? ((line: string) => process.stderr.write(line));
  const cap = input.scheduled ? (input.maxModelReviews ?? SWEEP_MAX_MODEL_REVIEWS) : Infinity;
  let claimed = 0;
  let deferredByCap = 0;
  const gate: SweepModelGate = {
    claimModelCall: () => {
      if (claimed >= cap) {
        deferredByCap += 1;
        return false;
      }
      claimed += 1;
      return true;
    },
  };
  let failures = 0;
  for (const [index, number] of input.pullRequests.entries()) {
    try {
      await input.reviewPullRequest(number, gate);
    } catch (error) {
      const code = error instanceof GitHubAppError ? error.code : 'reviewer_error';
      if (input.scheduled && isReviewSizeLimitCode(code)) {
        write(
          `trusted-reviewer PR #${number} is too large for automated review and needs a human: ${code}\n`,
        );
        continue;
      }
      failures += 1;
      write(`trusted-reviewer PR #${number} failed: ${code}\n`);
      if (isModelProviderStopCode(code)) {
        // The provider refused this run. Every later PR would be refused the
        // same way and spend more of the limit, so stop and leave them for the
        // next run. Deferred PRs are not reviewed, so the run still fails.
        const deferred = input.pullRequests.length - index - 1;
        write(
          `trusted-reviewer stopped: model provider refused (${code}); ${deferred} pull requests deferred to the next run\n`,
        );
        break;
      }
    }
  }
  if (deferredByCap > 0) {
    write(
      `trusted-reviewer model review cap of ${cap} reached; ${deferredByCap} pull requests deferred to the next run\n`,
    );
  }
  return failures;
}

const POLICY_VERSION_PUNCTUATION: ReadonlySet<string> = new Set(['.', '_', ':', '-']);
const BOT_LOGIN_SUFFIX = '[bot]';

/** 1 to 128 ASCII letters, digits, dot, underscore, colon or hyphen. */
export function isPolicyVersionLabel(value: string): boolean {
  if (value.length === 0 || value.length > 128) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (
      !(
        isAsciiLetterCode(code) ||
        isDigitCode(code) ||
        POLICY_VERSION_PUNCTUATION.has(value[index] ?? '')
      )
    )
      return false;
  }
  return true;
}

/** A GitHub App bot login: ASCII letters, digits or hyphens, then [bot]. */
export function isAppBotLogin(value: string): boolean {
  if (!value.endsWith(BOT_LOGIN_SUFFIX)) return false;
  const name = value.slice(0, -BOT_LOGIN_SUFFIX.length);
  if (name.length === 0) return false;
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index);
    if (!(isAsciiLetterCode(code) || isDigitCode(code) || code === 0x2d)) return false;
  }
  return true;
}

export interface ReviewerModelConfig {
  provider: ReviewProviderId;
  apiKey: string;
  /** Provider model slug sent in the request. */
  model: string;
  /** Model identifier written into the review binding and receipt. */
  boundModel: string;
  policyVersion: string;
}

/**
 * Read the model provider settings. Every value is required and checked here,
 * so a missing or unknown provider, a missing key for the chosen provider, or
 * a malformed model stops the run before any network call.
 */
export function readReviewerModelConfig(
  env: Readonly<Record<string, string | undefined>>,
): ReviewerModelConfig {
  const read = (name: string): string => {
    const value = env[name]?.trim() ?? '';
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const providerText = read('REVIEW_PROVIDER');
  if (!isReviewProviderId(providerText))
    throw new Error(`REVIEW_PROVIDER must be one of: ${REVIEW_PROVIDER_IDS.join(', ')}`);
  const spec = reviewProviderSpec(providerText);
  const apiKey = read(spec.apiKeyEnv);
  const model = read('REVIEW_MODEL');
  if (spec.id === 'openrouter' && model !== OPENROUTER_PINNED_MODEL)
    throw new Error(`REVIEW_MODEL must be the pinned openrouter model ${OPENROUTER_PINNED_MODEL}`);
  if (!isValidReviewModel(spec.id, model))
    throw new Error(`REVIEW_MODEL is not a valid ${spec.id} model name`);
  const policyVersion = read('REVIEW_POLICY_VERSION');
  if (!isPolicyVersionLabel(policyVersion)) throw new Error('invalid REVIEW_POLICY_VERSION');
  return {
    provider: spec.id,
    apiKey,
    model,
    boundModel: reviewModelBindingId(spec.id, model),
    policyVersion,
  };
}

function required(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveInteger(name: string): number {
  const value = required(name);
  const parsed = Number(value);
  if (!(isPositiveDecimal(value) && Number.isSafeInteger(parsed)))
    throw new Error(`${name} must be a positive integer`);
  return parsed;
}

async function main(): Promise<void> {
  // Checked before any credential or network use. Unset means off. In laptop
  // mode the laptop reviewer owns reviews, so this hosted job does nothing.
  const mode = readReviewerMode(process.env);
  if (!runsCloudReview(mode)) {
    process.stderr.write(
      `trusted-reviewer is ${mode}: REVEALFLEET_REVIEWER_MODE is not cloud, so no hosted review ran\n`,
    );
    return;
  }
  const repositoryId = positiveInteger('GITHUB_REPOSITORY_ID');
  const reviewer = {
    id: positiveInteger('GITHUB_REVIEWER_BOT_ID'),
    login: required('GITHUB_REVIEWER_BOT_LOGIN'),
  };
  if (!isAppBotLogin(reviewer.login))
    throw new Error('GITHUB_REVIEWER_BOT_LOGIN must name a GitHub App bot');
  const { provider, apiKey, model, policyVersion } = readReviewerModelConfig(process.env);
  const reviewModel = providerReviewModel({ provider, apiKey, model, policyVersion });
  const github = new GitHubAppClient({
    appId: positiveInteger('GITHUB_APP_ID'),
    installationId: positiveInteger('GITHUB_INSTALLATION_ID'),
    repositoryId,
    repositoryFullName: required('GITHUB_REPOSITORY_FULL_NAME'),
    privateKey: required('GITHUB_APP_PRIVATE_KEY'),
    role: 'reviewer',
  });
  const handler = new TrustedReviewerWebhookHandler(
    github,
    { repositoryId, reviewer, policyVersion, model: reviewModel.boundModel },
    (snapshot) => reviewModel.review(snapshot),
    (baseSha) =>
      readCommittedReviewerMode(github, (entry) => readVerifiedBlob(github, entry), baseSha),
  );
  const scheduled = isScheduledReviewSweep(process.env);
  let pullRequests: number[];
  if (scheduled) {
    const selection = selectSweepPullRequests(
      await github.listOpenPullRequests('test'),
      Date.now(),
    );
    pullRequests = selection.numbers;
    process.stderr.write(
      `trusted-reviewer sweep: ${pullRequests.length} candidates, ${selection.skippedDraft} drafts and ${selection.skippedIdle} idle pull requests skipped\n`,
    );
  } else {
    pullRequests = [positiveInteger('REVIEW_PULL_REQUEST_NUMBER')];
  }
  const failures = await runTrustedReviewSweep({
    pullRequests,
    scheduled,
    reviewPullRequest: (number, gate) =>
      handler.reviewPullRequest(number, {
        sweep: scheduled,
        claimModelCall: gate.claimModelCall,
      }),
  });
  if (reviewSweepExitCode(failures) !== 0) {
    throw new Error(`${failures} pull request reviews incomplete`);
  }
}

function invokedAsCli(): boolean {
  const entry = process.argv[1] ?? '';
  return entry.endsWith('trusted-reviewer-run.ts') || entry.endsWith('trusted-reviewer-run.js');
}

if (invokedAsCli()) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `trusted-reviewer failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exitCode = 1;
  });
}
