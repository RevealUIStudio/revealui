import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { GitTreeEntry } from './github-app.js';
import {
  committedReviewerModeInTree,
  parseCommittedReviewerMode,
  REVIEWER_MODE_FILE,
  readCommittedReviewerMode,
} from './reviewer-mode-lock.js';

const entry = (overrides: Partial<GitTreeEntry> = {}): GitTreeEntry => ({
  path: REVIEWER_MODE_FILE,
  mode: '100644',
  type: 'blob',
  sha: 'a'.repeat(40),
  size: 30,
  ...overrides,
});

describe('committed reviewer mode (P2-1)', () => {
  it('reads each named mode from a strict file', () => {
    expect(parseCommittedReviewerMode('{"version":1,"mode":"laptop"}')).toBe('laptop');
    expect(parseCommittedReviewerMode('{"version":1,"mode":"cloud"}\n')).toBe('cloud');
    expect(parseCommittedReviewerMode('{"version":1,"mode":"off"}')).toBe('off');
  });

  it.each([
    undefined,
    '',
    'laptop',
    '{"mode":"laptop"}',
    '{"version":"1","mode":"laptop"}',
    '{"version":1,"mode":"Laptop"}',
    '{"version":1,"mode":"laptop","extra":1}',
    '{"version":1,"mode":"cloud","mode":"laptop"}',
    `{"version":1,"mode":"laptop"}${' '.repeat(2000)}`,
  ])('reads %j as off', (text) => {
    expect(parseCommittedReviewerMode(text)).toBe('off');
  });

  it('ships as off in this repository, so neither reviewer runs until a gated change', async () => {
    const text = await readFile(new URL('../config/reviewer-mode.json', import.meta.url), 'utf8');
    expect(parseCommittedReviewerMode(text)).toBe('off');
  });

  it('counts only a regular blob at the exact path', async () => {
    const read = vi.fn(async () => ({ text: '{"version":1,"mode":"laptop"}' }));
    await expect(committedReviewerModeInTree([entry()], read)).resolves.toBe('laptop');
    for (const tree of [
      [],
      [entry({ mode: '120000' })],
      [entry({ mode: '100755' })],
      [entry({ type: 'tree', mode: '040000' })],
      [entry({ path: `${REVIEWER_MODE_FILE}.bak` })],
      [entry({ size: 5000 })],
    ]) {
      read.mockClear();
      await expect(committedReviewerModeInTree(tree, read)).resolves.toBe('off');
      expect(read).not.toHaveBeenCalled();
    }
  });

  it('reads off when the verified blob read fails or is not text', async () => {
    await expect(
      committedReviewerModeInTree([entry()], async () => {
        throw new Error('hash mismatch');
      }),
    ).resolves.toBe('off');
    await expect(committedReviewerModeInTree([entry()], async () => ({}))).resolves.toBe('off');
  });

  it('reads the tree of the exact commit it is given', async () => {
    const client = {
      getCommitTree: vi.fn(async () => 't'.repeat(40)),
      getTree: vi.fn(async () => [entry()]),
    };
    const read = vi.fn(async () => ({ text: '{"version":1,"mode":"cloud"}' }));
    await expect(readCommittedReviewerMode(client, read, 'b'.repeat(40))).resolves.toBe('cloud');
    expect(client.getCommitTree).toHaveBeenCalledWith('b'.repeat(40));
    expect(client.getTree).toHaveBeenCalledWith('t'.repeat(40));
  });
});
