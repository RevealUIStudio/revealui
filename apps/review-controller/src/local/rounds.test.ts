import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  effectiveRequestChangesRounds,
  emptyRoundState,
  encodeRoundState,
  escalateRound,
  type LaptopRoundState,
  listRoundStates,
  loadRoundState,
  MAX_REQUEST_CHANGES_ROUNDS,
  MAX_ROUND_ENTRIES,
  parseRoundState,
  raiseRemoteFloor,
  reserveRound,
  roundGate,
  roundStateFileName,
  saveRoundState,
  settleRound,
} from './rounds.js';

const REPO = 'RevealUIStudio/revealui';
const head = (n: number) => n.toString(16).padStart(40, '0');
const base = '2'.repeat(40);
const entry = (n: number, event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT') => ({
  headSha: head(n),
  baseSha: base,
  verdict: event === 'REQUEST_CHANGES' ? ('REQUEST_CHANGES' as const) : ('APPROVE' as const),
  event,
  rules: [],
});

function posted(state: LaptopRoundState, n: number, event: 'REQUEST_CHANGES' | 'COMMENT') {
  const reserved = reserveRound(state, entry(n, event));
  return settleRound(reserved.state, head(n), { status: 'posted', reviewId: 100 + n });
}

describe('round counter (plan 11, L1)', () => {
  it('numbers change request rounds and stops at the limit', () => {
    let state = emptyRoundState(REPO, 7);
    const first = reserveRound(state, entry(1, 'REQUEST_CHANGES'));
    expect(first.round).toBe(1);
    state = settleRound(first.state, head(1), { status: 'posted', reviewId: 11 });
    const comment = reserveRound(state, entry(2, 'COMMENT'));
    expect(comment.round).toBe(0);
    state = posted(state, 3, 'REQUEST_CHANGES');
    expect(effectiveRequestChangesRounds(state)).toBe(MAX_REQUEST_CHANGES_ROUNDS);
    expect(roundGate(state, head(4))).toEqual({
      allowed: false,
      kind: 'escalate',
      reason: 'round_limit_reached',
    });
    expect(() => reserveRound(state, entry(4, 'COMMENT'))).toThrow('round_limit_reached');
  });

  it('never posts twice on one head and escalates an unsettled reservation', () => {
    let state = posted(emptyRoundState(REPO, 7), 1, 'COMMENT');
    expect(roundGate(state, head(1))).toMatchObject({ kind: 'skip', reason: 'already_posted' });
    state = reserveRound(state, entry(2, 'COMMENT')).state;
    expect(roundGate(state, head(2))).toMatchObject({
      kind: 'escalate',
      reason: 'post_outcome_unknown',
    });
  });

  it('frees an aborted reservation and does not count it', () => {
    let state = reserveRound(emptyRoundState(REPO, 7), entry(1, 'REQUEST_CHANGES')).state;
    expect(effectiveRequestChangesRounds(state)).toBe(1);
    state = settleRound(state, head(1), { status: 'aborted' });
    expect(effectiveRequestChangesRounds(state)).toBe(0);
    expect(roundGate(state, head(1))).toEqual({ allowed: true });
    expect(() => settleRound(state, head(1), { status: 'aborted' })).toThrow('round_not_reserved');
  });

  it('takes the GitHub floor when local state was lost, and never lowers it', () => {
    let state = raiseRemoteFloor(emptyRoundState(REPO, 7), 2);
    expect(roundGate(state, head(1))).toMatchObject({ reason: 'round_limit_reached' });
    state = raiseRemoteFloor(state, 0);
    expect(state.remoteFloor).toBe(2);
    expect(() => raiseRemoteFloor(state, -1)).toThrow();
    expect(() => raiseRemoteFloor(state, 1.5)).toThrow();
  });

  it('is sticky once escalated, and stops at the entry cap', () => {
    const escalated = escalateRound(emptyRoundState(REPO, 7), 'round_limit_reached');
    expect(roundGate(escalated, head(9))).toMatchObject({ reason: 'already_escalated' });
    expect(escalateRound(escalated, 'post_outcome_unknown').escalation).toBe('round_limit_reached');
    expect(() => escalateRound(escalated, 'Free text')).toThrow();
    let full = emptyRoundState(REPO, 8);
    for (let n = 1; n <= MAX_ROUND_ENTRIES; n++) {
      full = reserveRound(full, entry(n, 'COMMENT')).state;
      full = settleRound(full, head(n), { status: 'aborted' });
    }
    expect(roundGate(full, head(999))).toMatchObject({ reason: 'round_state_full' });
  });

  it('parses only strict canonical state for the same pull request', () => {
    const state = posted(emptyRoundState(REPO, 7), 1, 'REQUEST_CHANGES');
    const bytes = encodeRoundState(state);
    expect(parseRoundState(bytes, REPO, 7)).toEqual(state);
    expect(() => parseRoundState(bytes, REPO, 8)).toThrow('invalid_round_state');
    expect(() => parseRoundState(bytes, 'Other/repo', 7)).toThrow('invalid_round_state');
    const text = bytes.toString();
    for (const bad of [
      text.slice(0, -1),
      `${JSON.stringify(state, null, 2)}\n`,
      text.replace('"remoteFloor":0', '"remoteFloor":-1'),
      text.replace('"status":"posted"', '"status":"done"'),
      text.replace('"reviewId":101', '"reviewId":null'),
      text.replace('"escalation":null', '"escalation":"Free text"'),
      text.replace('"version":1', '"version":2'),
      'not json\n',
    ])
      expect(() => parseRoundState(Buffer.from(bad), REPO, 7)).toThrow('invalid_round_state');
  });

  it('names state files only from checked parts', () => {
    expect(roundStateFileName(REPO, 7)).toBe('RevealUIStudio-revealui-7.json');
    expect(() => roundStateFileName('a/b-c', 7)).toThrow();
    expect(() => roundStateFileName('../x', 7)).toThrow();
    expect(() => roundStateFileName(REPO, 0)).toThrow();
  });

  describe('on disk', () => {
    let root: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'rvw-rounds-'));
      await mkdir(join(root, 'rounds'), { mode: 0o700 });
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('saves atomically, loads back, and lists states in order', async () => {
      expect(await loadRoundState(root, REPO, 7)).toEqual(emptyRoundState(REPO, 7));
      const seven = posted(emptyRoundState(REPO, 7), 1, 'COMMENT');
      await saveRoundState(root, seven);
      await saveRoundState(root, emptyRoundState(REPO, 3));
      await writeFile(join(root, 'rounds', 'note.txt'), 'x', { mode: 0o600 });
      expect(await loadRoundState(root, REPO, 7)).toEqual(seven);
      expect((await listRoundStates(root, REPO)).map((state) => state.pullRequest)).toEqual([3, 7]);
      expect(await readFile(join(root, 'rounds', 'RevealUIStudio-revealui-7.json'), 'utf8')).toBe(
        encodeRoundState(seven).toString(),
      );
    });

    it('fails closed on a tampered state file', async () => {
      await writeFile(join(root, 'rounds', 'RevealUIStudio-revealui-7.json'), '{}\n', {
        mode: 0o600,
      });
      await expect(loadRoundState(root, REPO, 7)).rejects.toThrow('invalid_round_state');
    });
  });
});
