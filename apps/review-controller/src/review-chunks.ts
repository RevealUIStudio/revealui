import { createHash } from 'node:crypto';
import { GitHubAppError } from './github-app.js';
import {
  MAX_MODEL_INPUT_BYTES,
  MAX_REVIEW_CHUNK_CONCURRENCY,
  MAX_REVIEW_CHUNKS,
  type ReviewChunkLimits,
} from './review-limits.js';
import type { ChangedFileContent, ManifestFile, PullRequestSnapshot } from './snapshot.js';
import type { TrustedReviewBinding } from './trusted-review-binding.js';

const MYERS_LINE_LIMIT = 1_500;
const ANCHOR_GAP_LINE_LIMIT = 800;
const HUNK_CONTEXT_LINES = 3;
/** Stop Myers before its trace can grow with the full edit distance. */
const MAX_MYERS_DEPTH = 256;
/** Stop building pieces once a review would exceed this many per allowed chunk. */
const MAX_PLAN_PIECES_PER_CHUNK = 32;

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

interface HunkLine {
  op: 'context' | 'delete' | 'insert';
  text: string;
  baseLine: number | null;
  headLine: number | null;
}

interface Piece {
  path: string;
  payload: Record<string, unknown>;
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
  const maxPieces = limits.maxChunks * MAX_PLAN_PIECES_PER_CHUNK;
  const pieces: Piece[] = [];
  for (const file of input.snapshot.manifest.files) {
    const next = piecesForFile(file, input.snapshot.content, input.binding, limits);
    if (pieces.length + next.length > maxPieces) {
      throw new GitHubAppError('review_diff_too_large_for_chunking');
    }
    pieces.push(...next);
  }
  const groups = packPieces(pieces, input.binding, limits);
  const needsIntegration = groups.length > 1;
  const total = groups.length + (needsIntegration ? 1 : 0);
  if (total > limits.maxChunks) throw new GitHubAppError('review_diff_too_large_for_chunking');
  const chunks: ReviewChunk[] = groups.map((group, index) => {
    const files = uniquePaths(group.map((piece) => piece.path));
    const body = encodeChunk(
      input.binding,
      group.map((piece) => piece.payload),
      index + 1,
      total,
      'content',
    );
    if (Buffer.byteLength(body, 'utf8') > limits.maxInputBytes) {
      throw new GitHubAppError('review_diff_too_large_for_chunking');
    }
    return { index: index + 1, input: body, files, role: 'content' };
  });
  if (needsIntegration) {
    const integrationPieces = input.snapshot.manifest.files.flatMap((file) =>
      changePiecesForFile(file, input.snapshot.content, input.binding, limits),
    );
    const integrationFiles = uniquePaths(integrationPieces.map((piece) => piece.path));
    if (!samePaths(integrationFiles, changedFiles)) {
      throw new GitHubAppError('review_chunk_coverage_mismatch');
    }
    const integration = encodeChunk(
      input.binding,
      integrationPieces.map((piece) => piece.payload),
      total,
      total,
      'integration',
    );
    if (Buffer.byteLength(integration, 'utf8') > limits.maxInputBytes) {
      throw new GitHubAppError('review_chunks_not_integrable');
    }
    chunks.push({
      index: total,
      input: integration,
      files: integrationFiles,
      role: 'integration',
    });
  }
  const covered = uniquePaths(
    chunks.filter((chunk) => chunk.role === 'content').flatMap((chunk) => chunk.files),
  );
  if (!samePaths(covered, changedFiles)) throw new GitHubAppError('review_chunk_coverage_mismatch');
  return {
    mode: 'chunked',
    chunks,
    coverage: coverageFor(
      chunks.map((chunk) => chunk.input),
      covered,
    ),
  };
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

function piecesForFile(
  file: ManifestFile,
  content: readonly ChangedFileContent[],
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
): Piece[] {
  const rows = contentRows(file, content);
  const full: Piece = {
    path: file.path,
    payload: {
      path: file.path,
      status: file.status,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      representation: 'full',
      file,
      content: rows,
    },
  };
  if (chunkBytes(binding, [full.payload], limits, 'content') <= limits.maxInputBytes) return [full];
  return changePiecesForFile(file, rows, binding, limits);
}

function changePiecesForFile(
  file: ManifestFile,
  content: readonly ChangedFileContent[],
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
): Piece[] {
  const rows = contentRows(file, content);
  const base = rows.find((row) => row.side === 'base');
  const head = rows.find((row) => row.side === 'head');
  const baseText = base?.text ?? '';
  const headText = head?.text ?? '';
  const identity = {
    path: file.path,
    status: file.status,
    ...(file.previousPath ? { previousPath: file.previousPath } : {}),
    file,
    contentSha256: {
      ...(base ? { base: base.sha256 } : {}),
      ...(head ? { head: head.sha256 } : {}),
    },
  };
  if (needsCompleteText(file))
    return completeTextPieces(baseText, headText, identity, binding, limits);
  if (baseText === headText) return identicalTextPieces(baseText, identity, binding, limits);
  return hunkPieces(baseText, headText, identity, binding, limits);
}

function hunkPieces(
  baseText: string,
  headText: string,
  identity: Record<string, unknown>,
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
): Piece[] {
  const path = typeof identity.path === 'string' ? identity.path : '';
  if (!path) throw new GitHubAppError('review_chunk_coverage_mismatch');
  const groups = hunkGroups(tagEdits(diffLines(splitLines(baseText), splitLines(headText))));
  const slices = groups.flatMap((group) => splitHunk(group, binding, limits, identity));
  if (slices.length === 0) throw new GitHubAppError('review_chunk_coverage_mismatch');
  if (slices.length > limits.maxChunks * MAX_PLAN_PIECES_PER_CHUNK) {
    throw new GitHubAppError('review_diff_too_large_for_chunking');
  }
  return slices.map((lines, index) => ({
    path,
    payload: {
      ...identity,
      representation: 'hunks',
      hunkIndex: index + 1,
      hunkCount: slices.length,
      hunk: { lines },
    },
  }));
}

function needsCompleteText(file: ManifestFile): boolean {
  if (file.previousPath) return true;
  return Boolean(file.base?.mode && file.head?.mode && file.base.mode !== file.head.mode);
}

function completeTextPieces(
  baseText: string,
  headText: string,
  identity: Record<string, unknown>,
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
): Piece[] {
  const resulting = headText || baseText;
  const textPieces = identicalTextPieces(
    resulting,
    { ...identity, side: headText ? 'head' : 'base' },
    binding,
    limits,
  );
  if (baseText === headText) return textPieces;
  return [...textPieces, ...hunkPieces(baseText, headText, identity, binding, limits)];
}

function identicalTextPieces(
  text: string,
  identity: Record<string, unknown>,
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
): Piece[] {
  const path = typeof identity.path === 'string' ? identity.path : '';
  if (!path) throw new GitHubAppError('review_chunk_coverage_mismatch');
  const lines = splitLines(text);
  const piece = (slice: readonly string[], index: number, count: number): Piece => ({
    path,
    payload: {
      ...identity,
      representation: 'identical',
      partIndex: index,
      partCount: count,
      lines: slice,
    },
  });
  const overhead = chunkBytes(
    binding,
    [piece([], lines.length, lines.length).payload],
    limits,
    'content',
  );
  if (
    chunkBytes(binding, [piece(lines, 1, 1).payload], limits, 'content') <= limits.maxInputBytes
  ) {
    return [piece(lines, 1, 1)];
  }
  const groups: string[][] = [];
  let current: string[] = [];
  let bytes = overhead;
  for (const line of lines) {
    const size = Buffer.byteLength(JSON.stringify(line), 'utf8') + 1;
    if (overhead + size > limits.maxInputBytes) {
      throw new GitHubAppError('review_diff_too_large_for_chunking');
    }
    if (current.length > 0 && bytes + size > limits.maxInputBytes) {
      groups.push(current);
      current = [];
      bytes = overhead;
    }
    current.push(line);
    bytes += size;
  }
  if (current.length > 0) groups.push(current);
  if (groups.length === 0) throw new GitHubAppError('review_chunk_coverage_mismatch');
  if (groups.length > limits.maxChunks * MAX_PLAN_PIECES_PER_CHUNK) {
    throw new GitHubAppError('review_diff_too_large_for_chunking');
  }
  return groups.map((group, index) => {
    const part = piece(group, index + 1, groups.length);
    if (chunkBytes(binding, [part.payload], limits, 'content') > limits.maxInputBytes) {
      throw new GitHubAppError('review_diff_too_large_for_chunking');
    }
    return part;
  });
}

function contentRows(
  file: ManifestFile,
  content: readonly ChangedFileContent[],
): ChangedFileContent[] {
  const wanted: Array<{ side: 'base' | 'head'; path: string }> = [];
  if (file.base) wanted.push({ side: 'base', path: file.previousPath ?? file.path });
  if (file.head) wanted.push({ side: 'head', path: file.path });
  if (wanted.length === 0) throw new GitHubAppError('review_file_content_missing');
  return wanted.map((want) => {
    const row = content.find((item) => item.side === want.side && item.path === want.path);
    if (!row) throw new GitHubAppError('review_file_content_missing');
    return row;
  });
}

function splitHunk(
  lines: readonly HunkLine[],
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
  identity: Record<string, unknown>,
): HunkLine[][] {
  const overhead =
    chunkBytes(
      binding,
      [
        {
          ...identity,
          representation: 'hunks',
          hunkIndex: lines.length,
          hunkCount: lines.length,
          hunk: { lines: [] },
        },
      ],
      limits,
    ) + 64;
  const groups: HunkLine[][] = [];
  let current: HunkLine[] = [];
  let bytes = overhead;
  for (const line of lines) {
    const size = Buffer.byteLength(JSON.stringify(line), 'utf8') + 1;
    if (overhead + size > limits.maxInputBytes) {
      throw new GitHubAppError('review_diff_too_large_for_chunking');
    }
    if (current.length > 0 && bytes + size > limits.maxInputBytes) {
      groups.push(current);
      if (groups.length > limits.maxChunks * MAX_PLAN_PIECES_PER_CHUNK) {
        throw new GitHubAppError('review_diff_too_large_for_chunking');
      }
      current = [];
      bytes = overhead;
    }
    current.push(line);
    bytes += size;
  }
  if (current.length > 0) groups.push(current);
  if (groups.length === 0) throw new GitHubAppError('review_chunk_coverage_mismatch');
  if (groups.length > limits.maxChunks * MAX_PLAN_PIECES_PER_CHUNK) {
    throw new GitHubAppError('review_diff_too_large_for_chunking');
  }
  return groups;
}

function packPieces(
  pieces: readonly Piece[],
  binding: TrustedReviewBinding,
  limits: ReviewChunkLimits,
): Piece[][] {
  const groups: Piece[][] = [];
  let current: Piece[] = [];
  const fits = (group: readonly Piece[]): boolean =>
    chunkBytes(
      binding,
      group.map((piece) => piece.payload),
      limits,
    ) <= limits.maxInputBytes;
  for (const piece of pieces) {
    if (!fits([piece])) throw new GitHubAppError('review_diff_too_large_for_chunking');
    const trial = [...current, piece];
    if (current.length > 0 && fits(trial)) {
      current = trial;
      continue;
    }
    if (current.length > 0) {
      groups.push(current);
      if (groups.length >= limits.maxChunks)
        throw new GitHubAppError('review_diff_too_large_for_chunking');
    }
    current = [piece];
  }
  if (current.length > 0) {
    if (groups.length >= limits.maxChunks)
      throw new GitHubAppError('review_diff_too_large_for_chunking');
    groups.push(current);
  }
  if (groups.length === 0 || groups.length > limits.maxChunks) {
    throw new GitHubAppError('review_diff_too_large_for_chunking');
  }
  return groups;
}

function chunkBytes(
  binding: TrustedReviewBinding,
  parts: readonly unknown[],
  limits: ReviewChunkLimits,
  role: 'content' | 'integration' = 'content',
): number {
  return Buffer.byteLength(
    encodeChunk(binding, parts, limits.maxChunks, limits.maxChunks, role),
    'utf8',
  );
}

function encodeChunk(
  binding: TrustedReviewBinding,
  parts: readonly unknown[],
  index: number,
  count: number,
  role: 'content' | 'integration',
): string {
  const files: string[] = [];
  for (const part of parts) {
    if (!isRecord(part) || typeof part.path !== 'string') {
      throw new GitHubAppError('review_chunk_coverage_mismatch');
    }
    if (!files.includes(part.path)) files.push(part.path);
  }
  return JSON.stringify({
    binding,
    chunk: { index, count, files, role },
    parts,
  });
}

function uniquePaths(paths: readonly string[]): string[] {
  const unique: string[] = [];
  for (const path of paths) {
    if (!unique.includes(path)) unique.push(path);
  }
  return unique.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((path, index) => path === right[index]);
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

function tagEdits(edits: readonly LineEdit[]): HunkLine[] {
  let baseLine = 1;
  let headLine = 1;
  const tagged: HunkLine[] = [];
  for (const edit of edits) {
    if (edit.op === 'equal') {
      tagged.push({ op: 'context', text: edit.text, baseLine, headLine });
      baseLine += 1;
      headLine += 1;
    } else if (edit.op === 'delete') {
      tagged.push({ op: 'delete', text: edit.text, baseLine, headLine: null });
      baseLine += 1;
    } else {
      tagged.push({ op: 'insert', text: edit.text, baseLine: null, headLine });
      headLine += 1;
    }
  }
  return tagged;
}

function hunkGroups(lines: readonly HunkLine[]): HunkLine[][] {
  const changes: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.op !== 'context') changes.push(index);
  }
  if (changes.length === 0) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const change of changes) {
    const start = Math.max(0, change - HUNK_CONTEXT_LINES);
    const end = Math.min(lines.length, change + HUNK_CONTEXT_LINES + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  return ranges.map((range) => lines.slice(range.start, range.end));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
