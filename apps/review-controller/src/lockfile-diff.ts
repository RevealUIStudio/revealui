import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { ChangedFileContent } from './snapshot.js';

/**
 * Lockfiles are machine generated and often larger than the model input cap,
 * while a typical change touches a few lines. The trusted reviewer sends the
 * model a unified diff of base to head for these files, plus the sha256 of
 * both full sides, instead of the full text of both sides. Every other file
 * keeps its full base and head content.
 */
const LOCKFILE_NAMES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'Cargo.lock',
  'Gemfile.lock',
  'poetry.lock',
  'composer.lock',
  'go.sum',
]);

/** Above this edit distance the diff is not computed and the file stays whole. */
export const MAX_LOCKFILE_EDIT_DISTANCE = 4000;
const CONTEXT_LINES = 3;

export function isLockfile(path: string): boolean {
  return LOCKFILE_NAMES.has(posix.basename(path));
}

export interface LockfileDiff {
  path: string;
  baseSha256?: string;
  headSha256?: string;
  diff: string;
}

type Edit = { op: ' ' | '-' | '+'; line: string };

/** Myers O((N+M)D) line diff. Returns undefined when D exceeds maxD. */
export function diffLines(
  a: string[],
  b: string[],
  maxD = MAX_LOCKFILE_EDIT_DISTANCE,
): Edit[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const offset = max + 1;
  const trace: Int32Array<ArrayBuffer>[] = [];
  let v: Int32Array<ArrayBuffer> = new Int32Array(2 * max + 3);
  let found = -1;
  outer: for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return undefined;
  const edits: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d -= 1) {
    v = trace[d] as Int32Array<ArrayBuffer>;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : (v[offset + prevK] ?? 0);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      edits.push({ op: ' ', line: a[x - 1] ?? '' });
      x -= 1;
      y -= 1;
    }
    if (d > 0) {
      if (x === prevX) edits.push({ op: '+', line: b[y - 1] ?? '' });
      else edits.push({ op: '-', line: a[x - 1] ?? '' });
      x = prevX;
      y = prevY;
    }
  }
  return edits.reverse();
}

/** Render edits as unified diff hunks with a few lines of context. */
export function unifiedDiff(path: string, edits: Edit[]): string {
  const out = [`--- a/${path}`, `+++ b/${path}`];
  let i = 0;
  let aLine = 1;
  let bLine = 1;
  while (i < edits.length) {
    if ((edits[i] as Edit).op === ' ') {
      i += 1;
      aLine += 1;
      bLine += 1;
      continue;
    }
    const start = Math.max(0, i - CONTEXT_LINES);
    let end = i;
    let quiet = 0;
    while (end < edits.length && quiet <= CONTEXT_LINES * 2) {
      quiet = (edits[end] as Edit).op === ' ' ? quiet + 1 : 0;
      end += 1;
    }
    end = Math.min(edits.length, end - Math.max(0, quiet - CONTEXT_LINES));
    const back = i - start;
    let aStart = aLine - back;
    let bStart = bLine - back;
    let aCount = 0;
    let bCount = 0;
    const body: string[] = [];
    for (let j = start; j < end; j += 1) {
      const edit = edits[j] as Edit;
      body.push(`${edit.op}${edit.line}`);
      if (edit.op !== '+') aCount += 1;
      if (edit.op !== '-') bCount += 1;
    }
    if (aCount === 0) aStart -= 1;
    if (bCount === 0) bStart -= 1;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, ...body);
    for (let j = i; j < end; j += 1) {
      if ((edits[j] as Edit).op !== '+') aLine += 1;
      if ((edits[j] as Edit).op !== '-') bLine += 1;
    }
    i = end;
  }
  return out.join('\n');
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Split snapshot content into full-text entries and lockfile diffs. A lockfile
 * whose diff cannot be computed within the edit budget stays as full text, so
 * the size check still decides and the model never sees a partial file.
 */
export function compactLockfiles(content: ChangedFileContent[]): {
  content: ChangedFileContent[];
  lockfileDiffs: LockfileDiff[];
} {
  const byPath = new Map<string, { base?: ChangedFileContent; head?: ChangedFileContent }>();
  for (const entry of content) {
    if (!isLockfile(entry.path)) continue;
    const sides = byPath.get(entry.path) ?? {};
    sides[entry.side] = entry;
    byPath.set(entry.path, sides);
  }
  const lockfileDiffs: LockfileDiff[] = [];
  const compacted = new Set<string>();
  for (const [path, sides] of [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const baseText = sides.base?.text ?? '';
    const headText = sides.head?.text ?? '';
    const edits = diffLines(baseText.split('\n'), headText.split('\n'));
    if (!edits) continue;
    lockfileDiffs.push({
      path,
      baseSha256: sides.base ? sha256(baseText) : undefined,
      headSha256: sides.head ? sha256(headText) : undefined,
      diff: unifiedDiff(path, edits),
    });
    compacted.add(path);
  }
  return { content: content.filter((entry) => !compacted.has(entry.path)), lockfileDiffs };
}
