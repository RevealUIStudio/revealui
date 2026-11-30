import { createHash } from 'node:crypto';
import { GitHubAppError } from './github-app.js';
import {
  MAX_MODEL_INPUT_BYTES,
  MAX_REVIEW_CHUNK_CONCURRENCY,
  MAX_REVIEW_CHUNKS,
  type ReviewChunkLimits,
} from './review-limits.js';
import type { PullRequestSnapshot } from './snapshot.js';
import type { TrustedReviewBinding } from './trusted-review-binding.js';

const MYERS_LINE_LIMIT = 1_500;
const ANCHOR_GAP_LINE_LIMIT = 800;
/** Stop Myers before its trace can grow with the full edit distance. */
const MAX_MYERS_DEPTH = 256;
export interface ReviewCoverage {
  chunkCount: number;
  files: string[];
  diffSha256: string;
}

export interface ReviewChunk {
  index: number;
  input: string;
  files: string[];
  role: 'content' | 'integration';
}

export interface ReviewChunkPlan {
  mode: 'single' | 'chunked';
  chunks: ReviewChunk[];
  coverage: ReviewCoverage;
}

interface LineEdit {
  op: 'equal' | 'delete' | 'insert';
  text: string;
}

export function resolveReviewChunkLimits(
  overrides?: Partial<ReviewChunkLimits>,
): ReviewChunkLimits {
  const limits: ReviewChunkLimits = {
    maxInputBytes: overrides?.maxInputBytes ?? MAX_MODEL_INPUT_BYTES,
    maxChunks: overrides?.maxChunks ?? MAX_REVIEW_CHUNKS,
    maxChunkConcurrency: overrides?.maxChunkConcurrency ?? MAX_REVIEW_CHUNK_CONCURRENCY,
  };
  if (
    !Number.isSafeInteger(limits.maxInputBytes) ||
    limits.maxInputBytes < 1024 ||
    limits.maxInputBytes > MAX_MODEL_INPUT_BYTES ||
    !Number.isSafeInteger(limits.maxChunks) ||
    limits.maxChunks < 1 ||
    limits.maxChunks > MAX_REVIEW_CHUNKS ||
    !Number.isSafeInteger(limits.maxChunkConcurrency) ||
    limits.maxChunkConcurrency < 1 ||
    limits.maxChunkConcurrency > MAX_REVIEW_CHUNK_CONCURRENCY
  ) {
    throw new GitHubAppError('invalid_review_chunk_limits');
  }
  return limits;
}

export function planReviewChunks(input: {
  snapshot: PullRequestSnapshot;
  binding: TrustedReviewBinding;
  limits?: Partial<ReviewChunkLimits>;
}): ReviewChunkPlan {
  const limits = resolveReviewChunkLimits(input.limits);
  const changedFiles = changedFilePaths(input.snapshot);
  const fullInput = JSON.stringify({
    binding: input.binding,
    files: input.snapshot.manifest.files,
    content: input.snapshot.content,
  });
  if (Buffer.byteLength(fullInput, 'utf8') <= limits.maxInputBytes) {
    return {
      mode: 'single',
      chunks: [{ index: 1, input: fullInput, files: changedFiles, role: 'content' }],
      coverage: coverageFor([fullInput], changedFiles),
    };
  }
  // The bytes that did not fit are the file text. A nearby hunk would omit the rest
  // of the file, and path coverage would still look complete. Fail closed instead.
  throw new GitHubAppError('review_chunks_not_integrable');
}

export function coverageMatchesPlan(value: unknown, expected: ReviewCoverage): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !keys.includes('chunkCount') ||
    !keys.includes('diffSha256') ||
    !keys.includes('files')
  ) {
    return false;
  }
  if (value.chunkCount !== expected.chunkCount || value.diffSha256 !== expected.diffSha256)
    return false;
  if (!Array.isArray(value.files) || value.files.length !== expected.files.length) return false;
  return value.files.every((file, index) => file === expected.files[index]);
}

function coverageFor(inputs: readonly string[], files: readonly string[]): ReviewCoverage {
  return {
    chunkCount: inputs.length,
    files: [...files],
    diffSha256: createHash('sha256').update(JSON.stringify(inputs), 'utf8').digest('hex'),
  };
}

function changedFilePaths(snapshot: PullRequestSnapshot): string[] {
  if (snapshot.manifest.fileCount !== snapshot.manifest.files.length) {
    throw new GitHubAppError('review_chunk_coverage_mismatch');
  }
  const paths = snapshot.manifest.files.map((file) => file.path);
  if (new Set(paths).size !== paths.length)
    throw new GitHubAppError('review_chunk_coverage_mismatch');
  return [...paths].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index <= text.length; index += 1) {
    if (index === text.length || text.charCodeAt(index) === 10) {
      lines.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return lines;
}

export function diffReviewLines(base: string, head: string): LineEdit[] {
  return diffLines(splitLines(base), splitLines(head));
}

function diffLines(base: readonly string[], head: readonly string[]): LineEdit[] {
  if (base.length <= MYERS_LINE_LIMIT && head.length <= MYERS_LINE_LIMIT) {
    return myersDiff(base, head) ?? linearEdits(base, head);
  }
  return anchorDiff(base, head);
}

function linearEdits(base: readonly string[], head: readonly string[]): LineEdit[] {
  return [
    ...base.map((text) => ({ op: 'delete' as const, text })),
    ...head.map((text) => ({ op: 'insert' as const, text })),
  ];
}

function myersDiff(base: readonly string[], head: readonly string[]): LineEdit[] | null {
  const max = Math.min(base.length + head.length, MAX_MYERS_DEPTH);
  const trace: Array<Map<number, number>> = [];
  const scores = new Map<number, number>([[1, 0]]);
  for (let depth = 0; depth <= max; depth += 1) {
    trace.push(new Map(scores));
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      const down =
        diagonal === -depth ||
        (diagonal !== depth && (scores.get(diagonal - 1) ?? 0) < (scores.get(diagonal + 1) ?? 0));
      let x = down ? (scores.get(diagonal + 1) ?? 0) : (scores.get(diagonal - 1) ?? 0) + 1;
      let y = x - diagonal;
      while (x < base.length && y < head.length && base[x] === head[y]) {
        x += 1;
        y += 1;
      }
      scores.set(diagonal, x);
      if (x >= base.length && y >= head.length) return backtrackMyers(trace, base, head);
    }
  }
  return null;
}

function backtrackMyers(
  trace: readonly Map<number, number>[],
  base: readonly string[],
  head: readonly string[],
): LineEdit[] {
  let x = base.length;
  let y = head.length;
  const edits: LineEdit[] = [];
  for (let depth = trace.length - 1; depth >= 0; depth -= 1) {
    const scores = trace[depth];
    if (!scores) throw new GitHubAppError('review_diff_too_large_for_chunking');
    const diagonal = x - y;
    const down =
      diagonal === -depth ||
      (diagonal !== depth && (scores.get(diagonal - 1) ?? 0) < (scores.get(diagonal + 1) ?? 0));
    const previous = down ? diagonal + 1 : diagonal - 1;
    const previousX = scores.get(previous) ?? 0;
    const previousY = previousX - previous;
    while (x > previousX && y > previousY) {
      const text = base[x - 1];
      if (text === undefined) throw new GitHubAppError('review_chunk_coverage_mismatch');
      edits.push({ op: 'equal', text });
      x -= 1;
      y -= 1;
    }
    if (depth > 0) {
      if (x === previousX) {
        const text = head[y - 1];
        if (text === undefined) throw new GitHubAppError('review_chunk_coverage_mismatch');
        edits.push({ op: 'insert', text });
        y -= 1;
      } else {
        const text = base[x - 1];
        if (text === undefined) throw new GitHubAppError('review_chunk_coverage_mismatch');
        edits.push({ op: 'delete', text });
        x -= 1;
      }
    }
  }
  edits.reverse();
  return edits;
}

function anchorDiff(base: readonly string[], head: readonly string[]): LineEdit[] {
  const baseUnique = uniqueLineIndexes(base);
  const headUnique = uniqueLineIndexes(head);
  const pairs: Array<{ base: number; head: number }> = [];
  for (const [line, baseIndex] of baseUnique) {
    const headIndex = headUnique.get(line);
    if (headIndex !== undefined) pairs.push({ base: baseIndex, head: headIndex });
  }
  pairs.sort((left, right) => left.base - right.base);
  const anchors = longestIncreasingPairs(pairs);
  const edits: LineEdit[] = [];
  let baseCursor = 0;
  let headCursor = 0;
  for (const anchor of anchors) {
    edits.push(...diffGap(base, head, baseCursor, anchor.base, headCursor, anchor.head));
    const text = base[anchor.base];
    if (text === undefined) throw new GitHubAppError('review_chunk_coverage_mismatch');
    edits.push({ op: 'equal', text });
    baseCursor = anchor.base + 1;
    headCursor = anchor.head + 1;
  }
  edits.push(...diffGap(base, head, baseCursor, base.length, headCursor, head.length));
  return edits;
}

function diffGap(
  base: readonly string[],
  head: readonly string[],
  baseStart: number,
  baseEnd: number,
  headStart: number,
  headEnd: number,
): LineEdit[] {
  const left = base.slice(baseStart, baseEnd);
  const right = head.slice(headStart, headEnd);
  if (left.length <= ANCHOR_GAP_LINE_LIMIT && right.length <= ANCHOR_GAP_LINE_LIMIT) {
    const myers = myersDiff(left, right);
    if (myers) return myers;
  }
  return linearEdits(left, right);
}

function uniqueLineIndexes(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  const indexes = new Map<string, number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && counts.get(line) === 1) indexes.set(line, index);
  }
  return indexes;
}

function longestIncreasingPairs(
  pairs: readonly { base: number; head: number }[],
): Array<{ base: number; head: number }> {
  const tails: number[] = [];
  const tailIndexes: number[] = [];
  const previous = new Array<number>(pairs.length).fill(-1);
  for (let index = 0; index < pairs.length; index += 1) {
    const head = pairs[index]?.head ?? 0;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((tails[mid] ?? 0) < head) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[index] = tailIndexes[low - 1] ?? -1;
    tails[low] = head;
    tailIndexes[low] = index;
  }
  const chain: Array<{ base: number; head: number }> = [];
  let cursor = tailIndexes[tails.length - 1] ?? -1;
  while (cursor >= 0) {
    const pair = pairs[cursor];
    if (pair) chain.push(pair);
    cursor = previous[cursor] ?? -1;
  }
  chain.reverse();
  return chain;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
