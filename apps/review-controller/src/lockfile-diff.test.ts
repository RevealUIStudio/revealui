import { describe, expect, it } from 'vitest';
import { compactLockfiles, diffLines, isLockfile, unifiedDiff } from './lockfile-diff.js';
import type { ChangedFileContent } from './snapshot.js';

/** Apply a unified diff produced by unifiedDiff to the base lines. */
function applyUnified(base: string[], diff: string): string[] {
  const lines = diff.split('\n').slice(2);
  const out: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < lines.length) {
    const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(lines[i]!);
    if (!header) throw new Error(`bad hunk header ${lines[i]}`);
    const aStart = Number(header[1]);
    const aCount = Number(header[2]);
    const from = aCount === 0 ? aStart : aStart - 1;
    while (cursor < from) out.push(base[cursor++]!);
    i += 1;
    while (i < lines.length && !lines[i]!.startsWith('@@ ')) {
      const op = lines[i]![0];
      const text = lines[i]!.slice(1);
      if (op === ' ') {
        expect(base[cursor]).toBe(text);
        out.push(text);
        cursor += 1;
      } else if (op === '-') {
        expect(base[cursor]).toBe(text);
        cursor += 1;
      } else out.push(text);
      i += 1;
    }
  }
  while (cursor < base.length) out.push(base[cursor++]!);
  return out;
}

function lockfile(lines: number, seed = 0): string[] {
  return Array.from(
    { length: lines },
    (_, n) =>
      `  /pkg-${n}@${(n * 7 + seed) % 97}.0.0: { integrity: sha512-${n.toString(36).padStart(60, 'x')} }`,
  );
}

describe('lockfile diff', () => {
  it('recognizes lockfiles by name only', () => {
    expect(isLockfile('pnpm-lock.yaml')).toBe(true);
    expect(isLockfile('apps/x/Cargo.lock')).toBe(true);
    expect(isLockfile('docs/pnpm-lock.yaml.md')).toBe(false);
    expect(isLockfile('package.json')).toBe(false);
  });

  it('round-trips scattered edits, inserts and deletes', () => {
    const base = lockfile(5000);
    const head = [...base];
    head[10] = 'changed ten';
    head.splice(2000, 1);
    head.splice(3500, 0, 'inserted a', 'inserted b');
    head[head.length - 1] = 'changed last';
    head.unshift('new first');
    const edits = diffLines(base, head);
    expect(edits).toBeDefined();
    const diff = unifiedDiff('pnpm-lock.yaml', edits!);
    expect(applyUnified(base, diff)).toEqual(head);
    expect(diff.length).toBeLessThan(4000);
  });

  it('handles empty sides', () => {
    for (const [a, b] of [
      [[], ['x', 'y']],
      [['x', 'y'], []],
      [['same'], ['same']],
    ] as Array<[string[], string[]]>) {
      const edits = diffLines(a, b)!;
      expect(applyUnified(a, unifiedDiff('yarn.lock', edits))).toEqual(b);
    }
  });

  it('gives up past the edit budget instead of truncating', () => {
    expect(diffLines(lockfile(300, 1), lockfile(300, 2), 10)).toBeUndefined();
  });

  it('replaces a large lockfile pair with a small diff and keeps other files whole', () => {
    const base = lockfile(9000).join('\n');
    const head = base.replace('/pkg-42@', '/pkg-42-bumped@');
    expect(base.length).toBeGreaterThan(512 * 1024);
    const entry = (path: string, side: 'base' | 'head', text: string): ChangedFileContent => ({
      path,
      side,
      blobSha: side === 'base' ? 'b'.repeat(40) : 'h'.repeat(40),
      sha256: '0'.repeat(64),
      text,
    });
    const result = compactLockfiles([
      entry('pnpm-lock.yaml', 'base', base),
      entry('pnpm-lock.yaml', 'head', head),
      entry('package.json', 'base', '{}'),
      entry('package.json', 'head', '{"a":1}'),
    ]);
    expect(result.content.map((c) => `${c.path}:${c.side}`)).toEqual([
      'package.json:base',
      'package.json:head',
    ]);
    expect(result.lockfileDiffs).toHaveLength(1);
    expect(result.lockfileDiffs[0]!.diff).toContain('+  /pkg-42-bumped@');
    expect(result.lockfileDiffs[0]!.diff.length).toBeLessThan(2000);
    expect(result.lockfileDiffs[0]!.baseSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.lockfileDiffs[0]!.headSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
