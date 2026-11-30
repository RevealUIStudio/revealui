// Bounded above the measured 101-file, 4.3 MiB controller rollout while
// remaining below GitHub's 3,000-file API ceiling and the worker's memory budget.
export const MAX_REVIEW_FILES = 256;
export const MAX_REVIEW_BLOB_BYTES = 1024 * 1024;
export const MAX_REVIEW_CONTENT_BYTES = 8 * 1024 * 1024;

/** One model input, in UTF-8 bytes. Inputs above this are reviewed in chunks. */
export const MAX_MODEL_INPUT_BYTES = 512 * 1024;

/**
 * Hard ceiling on model calls for one pull request.
 * Total input is at most this count times {@link MAX_MODEL_INPUT_BYTES}.
 * Above the ceiling the review fails closed.
 */
export const MAX_REVIEW_CHUNKS = 8;

/** Parallel model calls while a review is split into chunks. */
export const MAX_REVIEW_CHUNK_CONCURRENCY = 4;

export interface ReviewChunkLimits {
  maxInputBytes: number;
  maxChunks: number;
  maxChunkConcurrency: number;
}
