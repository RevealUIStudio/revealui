import type { GitHubAppClient, GitTreeEntry } from './github-app.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './local/strict-json.js';
import { REVIEWER_MODES, type ReviewerMode } from './review-model.js';

/**
 * The committed reviewer mode (Security P2-1, mode exclusivity). The hosted
 * job sees only the repository variable and the laptop sees only its own
 * environment, so neither can prove the other is off. Both therefore also
 * read this one file, at the exact base commit of the pull request they
 * review, and run only when it names their own mode. One commit can name only
 * one mode, so for any one base the hosted job and the laptop can never both
 * review. The file lives under apps/review-controller/ (a gated path), so it
 * changes only through a reviewed pull request. A missing, unreadable or
 * invalid file reads as off, so neither side runs.
 */
export const REVIEWER_MODE_FILE = 'apps/review-controller/config/reviewer-mode.json';
export const REVIEWER_MODE_FILE_VERSION = 1;
const MODE_FILE_KEYS = ['version', 'mode'] as const;
/** The file is tiny; anything larger is not a mode file. */
const MAX_MODE_FILE_BYTES = 1024;

export type ReviewerModeLockClient = Pick<GitHubAppClient, 'getCommitTree' | 'getTree'>;

/** Reads one blob and proves its bytes match the tree entry; returns text or undefined. */
export type VerifiedBlobReader = (
  entry: Pick<GitTreeEntry, 'sha' | 'size'>,
) => Promise<{ text?: string }>;

/** Parse the committed mode file. Any problem reads as off. */
export function parseCommittedReviewerMode(text: string | undefined): ReviewerMode {
  if (text === undefined || text.length > MAX_MODE_FILE_BYTES) return 'off';
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch {
    return 'off';
  }
  if (!(isJsonObject(parsed) && hasExactKeys(parsed, MODE_FILE_KEYS))) return 'off';
  if (parsed.version !== REVIEWER_MODE_FILE_VERSION) return 'off';
  return REVIEWER_MODES.find((mode) => mode === parsed.mode) ?? 'off';
}

/** The committed mode in one tree. Only a regular blob counts; a symlink or tree reads as off. */
export async function committedReviewerModeInTree(
  tree: readonly GitTreeEntry[],
  readBlob: VerifiedBlobReader,
): Promise<ReviewerMode> {
  const entry = tree.find((item) => item.path === REVIEWER_MODE_FILE);
  if (entry?.type !== 'blob' || entry.mode !== '100644') return 'off';
  if (typeof entry.size === 'number' && entry.size > MAX_MODE_FILE_BYTES) return 'off';
  try {
    return parseCommittedReviewerMode((await readBlob(entry)).text);
  } catch {
    return 'off';
  }
}

/** The committed mode at one exact commit, read by API. */
export async function readCommittedReviewerMode(
  client: ReviewerModeLockClient,
  readBlob: VerifiedBlobReader,
  commitSha: string,
): Promise<ReviewerMode> {
  const tree = await client.getTree(await client.getCommitTree(commitSha));
  return committedReviewerModeInTree(tree, readBlob);
}
