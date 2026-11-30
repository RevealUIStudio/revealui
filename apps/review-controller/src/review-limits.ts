// Bounded above the measured 101-file, 4.3 MiB controller rollout while
// remaining below GitHub's 3,000-file API ceiling and the worker's memory budget.
export const MAX_REVIEW_FILES = 256;
export const MAX_REVIEW_BLOB_BYTES = 1024 * 1024;
export const MAX_REVIEW_CONTENT_BYTES = 8 * 1024 * 1024;

/**
 * One model input, in UTF-8 bytes.
 * Whole-file pieces, including the binding and the compact diff, pack up to this size.
 * A single file that cannot fit fails closed with review_file_too_large_for_model.
 * This cap is fixed. Callers cannot raise it.
 */
export const MAX_MODEL_INPUT_BYTES = 512 * 1024;

/**
 * Hard ceiling on model calls for one pull request, including the integration pass.
 * Total input is at most this count times {@link MAX_MODEL_INPUT_BYTES}.
 * Above the ceiling the review fails closed. Callers cannot raise this cap.
 */
export const MAX_REVIEW_CHUNKS = 8;

/** Files at or under this size are sent in full in a Tier B integration pass. Callers cannot raise it. */
export const INTEGRATION_FULLTEXT_FILE_MAX = 32 * 1024;

/** A larger per-file index fails closed. It is never truncated. Callers cannot raise it. */
export const INTEGRATION_INDEX_MAX_BYTES = 24 * 1024;

/** Controller constant. Not caller-supplied. */
export const INDEX_VERSION = 1;

/** Match-centered excerpt cap. The match site is kept. */
export const INDEX_EXCERPT_BYTES = 240;

export const INDEX_CONTEXT_LINES = 2;

/**
 * Deterministic size failures. A scheduled sweep logs these for a human and
 * does not treat them as an incomplete automated review. A single-PR run still fails.
 */
export const REVIEW_SIZE_LIMIT_CODES = [
  'review_file_too_large_for_model',
  'review_chunks_not_integrable',
  'review_integration_overflow',
  'review_diff_too_large_for_chunking',
  'review_blob_limit',
  'review_file_limit',
  'review_content_limit',
] as const;

export function isReviewSizeLimitCode(code: string): boolean {
  return REVIEW_SIZE_LIMIT_CODES.some((item) => item === code);
}

/** Parallel model calls while a review is split into chunks. */
export const MAX_REVIEW_CHUNK_CONCURRENCY = 4;

export interface ReviewChunkLimits {
  maxInputBytes: number;
  maxChunks: number;
  maxChunkConcurrency: number;
}
