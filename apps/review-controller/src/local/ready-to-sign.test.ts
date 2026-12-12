import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertPlainReadyText,
  type ReadyToSignItem,
  readyToSignFromStates,
  receiptCommand,
  receiptSignCommand,
  renderReadyToSign,
  writeReadyToSign,
} from './ready-to-sign.js';
import { emptyRoundState, escalateRound, reserveRound, settleRound } from './rounds.js';

const REPO = 'RevealUIStudio/revealui';
const at = new Date('2026-12-11T08:00:00.000Z');
const item = (overrides: Partial<ReadyToSignItem> = {}): ReadyToSignItem => ({
  pullRequest: 42,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  event: 'COMMENT',
  verdict: 'APPROVE',
  reviewId: 900,
  rules: [],
  ...overrides,
});

describe('pinned receipt commands (P3-3 from #3229)', () => {
  const head = 'c'.repeat(40);
  it('guards prepare on the live head and sign on the payload head', () => {
    const prepare = receiptCommand(77, head);
    expect(
      prepare.startsWith(
        `test "$(gh pr view 77 --repo RevealUIStudio/revealui --json headRefOid --jq .headRefOid)" = ${head} && `,
      ),
    ).toBe(true);
    expect(prepare).toContain('scripts/gates/signed-override/cli.ts prepare');
    expect(prepare).toContain('--gate sec-review');
    expect(prepare).toContain(`--out /tmp/owner-override-77-${'c'.repeat(12)}.payload`);
    const sign = receiptSignCommand(77, head);
    expect(sign).toContain(`grep -qF "head=${head} " /tmp/owner-override-77-`);
    expect(sign).toContain('ssh-keygen -Y sign -n revealfleet-override');
    expect(`${prepare}${sign}`.includes('sign-receipt')).toBe(false);
  });
});

describe('READY-TO-SIGN.md', () => {
  it('lists each item with head, base, review and a receipt command it never runs', () => {
    const text = renderReadyToSign({
      repository: REPO,
      generatedAt: at,
      ready: [
        item(),
        item({ pullRequest: 43, verdict: 'NEEDS_HUMAN', rules: ['github_directory'] }),
      ],
      escalations: [{ pullRequest: 44, reason: 'round_limit_reached' }],
    });
    expect(text).toContain('## Pull request 42');
    expect(text).toContain(`- Head: ${'a'.repeat(40)}`);
    expect(text).toContain('- Posted review: COMMENT, review id 900');
    expect(text).toContain(`    ${receiptCommand(42, 'a'.repeat(40))}`);
    expect(text).toContain(`    ${receiptSignCommand(42, 'a'.repeat(40))}`);
    expect(text).toContain(`- Head to sign for, pinned in both commands below: ${'a'.repeat(40)}`);
    expect(text).toContain('not qualified to approve');
    expect(text).toContain('- Rules fired: github_directory');
    expect(text).toContain('A Security second look is required before you sign.');
    expect(text).toContain('- Pull request 44: the change request round limit was reached');
    expect(text).toContain('Nothing in this file signs, merges or runs anything.');
    expect(() => assertPlainReadyText(text)).not.toThrow();
    expect(text.includes('\u2014') || text.includes('\u2013')).toBe(false);
  });

  it('says so when nothing is waiting', () => {
    expect(
      renderReadyToSign({ repository: REPO, generatedAt: at, ready: [], escalations: [] }),
    ).toContain('No pull request is waiting for a receipt.');
  });

  it('refuses any unchecked value', () => {
    const render = (ready: ReadyToSignItem[], repository = REPO) =>
      renderReadyToSign({ repository, generatedAt: at, ready, escalations: [] });
    expect(() => render([item()], 'Other/repo')).toThrow('invalid_ready_item');
    for (const bad of [
      { pullRequest: 0 },
      { headSha: 'x' },
      { baseSha: 'B'.repeat(40) },
      { reviewId: 0 },
      { rules: ['Free text'] },
      { event: 'REQUEST_CHANGES' },
      { event: 'APPROVE', verdict: 'NEEDS_HUMAN' },
    ] as Partial<ReadyToSignItem>[])
      expect(() => render([item(bad)])).toThrow('invalid_ready_item');
    expect(() =>
      renderReadyToSign({
        repository: REPO,
        generatedAt: at,
        ready: [],
        escalations: [{ pullRequest: 1, reason: 'Free text' }],
      }),
    ).toThrow('invalid_ready_item');
    expect(() => receiptCommand(-1, 'a'.repeat(40))).toThrow();
    expect(() => receiptCommand(42, 'not-a-sha')).toThrow();
    expect(() => receiptSignCommand(42, 'A'.repeat(40))).toThrow();
    expect(() => assertPlainReadyText('a @b')).toThrow();
    expect(() => assertPlainReadyText('dash \u2014')).toThrow();
  });

  it('takes the latest posted non change request review per pull request, and escalations', () => {
    let one = emptyRoundState(REPO, 1);
    one = settleRound(
      reserveRound(one, {
        headSha: 'c'.repeat(40),
        baseSha: 'b'.repeat(40),
        verdict: 'REQUEST_CHANGES',
        event: 'REQUEST_CHANGES',
        rules: [],
      }).state,
      'c'.repeat(40),
      { status: 'posted', reviewId: 5 },
    );
    const changesOnly = one;
    one = settleRound(
      reserveRound(one, {
        headSha: 'd'.repeat(40),
        baseSha: 'b'.repeat(40),
        verdict: 'APPROVE',
        event: 'COMMENT',
        rules: [],
      }).state,
      'd'.repeat(40),
      { status: 'posted', reviewId: 6 },
    );
    const escalated = escalateRound(emptyRoundState(REPO, 2), 'post_outcome_unknown');
    const { ready, escalations } = readyToSignFromStates([one, changesOnly, escalated]);
    expect(ready).toEqual([
      {
        pullRequest: 1,
        headSha: 'd'.repeat(40),
        baseSha: 'b'.repeat(40),
        event: 'COMMENT',
        verdict: 'APPROVE',
        reviewId: 6,
        rules: [],
      },
    ]);
    expect(escalations).toEqual([{ pullRequest: 2, reason: 'post_outcome_unknown' }]);
  });

  describe('on disk', () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'rvw-ready-'));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });
    it('writes ready/READY-TO-SIGN.md atomically, owner readable, not group writable', async () => {
      const path = await writeReadyToSign(root, {
        repository: REPO,
        generatedAt: at,
        ready: [item()],
        escalations: [],
      });
      expect(path).toBe(join(root, 'ready', 'READY-TO-SIGN.md'));
      expect(await readFile(path, 'utf8')).toContain(receiptCommand(42, 'a'.repeat(40)));
      expect((await stat(path)).mode & 0o777).toBe(0o640);
      expect((await stat(join(root, 'ready'))).mode & 0o027).toBe(0);
    });
  });
});
