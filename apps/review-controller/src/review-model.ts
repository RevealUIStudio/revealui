import type { PullRequestSnapshot } from './snapshot.js';
import type { ReviewDecision } from './trusted-reviewer.js';

export {
  FILE_TEXT_UNTRUSTED_LABEL,
  INTEGRATION_UNTRUSTED_LABEL,
} from './review-chunks.js';
export {
  CHUNK_INSTRUCTIONS,
  INTEGRATION_INSTRUCTIONS,
  REVIEW_INSTRUCTIONS,
} from './trusted-reviewer.js';

/**
 * One review backend. The trusted reviewer hands it one exact pull request
 * snapshot and gets back a decision. The reviewer validates, binds and posts
 * that decision itself, so a backend never posts, never holds the GitHub App
 * key, and cannot satisfy or lift a gate. Backends reuse the instructions and
 * untrusted-content labels exported above instead of writing their own policy.
 * Today the hosted provider path (providerReviewModel) is the only backend.
 */
export interface ReviewModel {
  /** Model identifier written into the review binding. */
  readonly boundModel: string;
  review(snapshot: PullRequestSnapshot): Promise<ReviewDecision>;
}

export const REVIEWER_MODE_ENV = 'REVEALFLEET_REVIEWER_MODE';
export const REVIEWER_MODES = ['off', 'cloud', 'laptop'] as const;
export type ReviewerMode = (typeof REVIEWER_MODES)[number];

/**
 * Which reviewer may run. Unset or blank means off, so a run with no explicit
 * choice reviews nothing and makes no model call. cloud runs the hosted
 * review. laptop runs only the laptop reviewer (apps/review-controller/src/local),
 * and the hosted job does nothing. Any other value stops the run.
 */
export function readReviewerMode(env: Readonly<Record<string, string | undefined>>): ReviewerMode {
  const value = env[REVIEWER_MODE_ENV]?.trim() ?? '';
  if (value === '') return 'off';
  const mode = REVIEWER_MODES.find((item) => item === value);
  if (!mode) throw new Error(`${REVIEWER_MODE_ENV} must be one of: ${REVIEWER_MODES.join(', ')}`);
  return mode;
}

/**
 * True only in cloud mode. The modes are exclusive: in laptop mode the hosted
 * job exits before any credential read, so it never reviews a head the laptop
 * reviewer owns, including one the laptop reviewer marked NEEDS_HUMAN with a
 * COMMENT review that the hosted dedupe does not count.
 */
export function runsCloudReview(mode: ReviewerMode): boolean {
  return mode === 'cloud';
}
