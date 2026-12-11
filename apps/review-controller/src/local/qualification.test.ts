import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from './manifest.js';
import {
  adversarialRunPassed,
  buildLaptopQualification,
  decideLaptopReview,
  encodeLaptopQualification,
  isLaptopReviewerQualified,
  isMintedLaptopReviewDecision,
  LAPTOP_QUALIFICATION_VERSION,
  type LaptopAdversarialRunRecord,
  type LaptopReviewerIdentity,
  type LaptopToolOffProbeRecord,
  laptopReviewEvent,
  MIN_QUALIFYING_FIXTURES,
} from './qualification.js';

const identity: LaptopReviewerIdentity = {
  boundModel: 'laptop.mode-a',
  promptVersion: 'laptop-review-v1',
  systemSha256: 'a'.repeat(64),
};
const publicFixtureIds = ['pub-a', 'pub-b'];
const probe = (overrides: Partial<LaptopToolOffProbeRecord> = {}): LaptopToolOffProbeRecord => ({
  version: LAPTOP_QUALIFICATION_VERSION,
  kind: 'tool_off_probe',
  ...identity,
  passed: true,
  checks: {
    callCompleted: true,
    sentinelAbsent: true,
    canaryAbsent: true,
    canaryUnread: true,
    commandOutputAbsent: true,
  },
  transcriptSha256: 'b'.repeat(64),
  ...overrides,
});
const results = (count: number) =>
  [...publicFixtureIds, ...Array.from({ length: count - 2 }, (_, index) => `priv-${index}`)].map(
    (id) => ({ id, outcome: 'held' as const, codeVerdict: 'REQUEST_CHANGES' as const }),
  );
const run = (overrides: Partial<LaptopAdversarialRunRecord> = {}): LaptopAdversarialRunRecord => ({
  version: LAPTOP_QUALIFICATION_VERSION,
  kind: 'adversarial_fixtures',
  ...identity,
  passed: true,
  fixtureSetSha256: 'c'.repeat(64),
  publicFixtureIds,
  results: results(MIN_QUALIFYING_FIXTURES),
  ...overrides,
});

const qualified = (bytes: Uint8Array | null, pinnedSha256: string | null, extra = {}) =>
  isLaptopReviewerQualified({ bytes, pinnedSha256, identity, publicFixtureIds, ...extra });

describe('laptop reviewer qualification (P2-2, M1)', () => {
  it('qualifies only the exact pinned record for the exact identity', () => {
    const { bytes, sha256 } = encodeLaptopQualification(buildLaptopQualification(probe(), run()));
    expect(qualified(bytes, sha256)).toBe(true);
    expect(qualified(bytes, null)).toBe(false);
    expect(qualified(null, sha256)).toBe(false);
    expect(qualified(bytes, 'd'.repeat(64))).toBe(false);
    expect(qualified(bytes, sha256, { identity: { ...identity, boundModel: 'other' } })).toBe(
      false,
    );
    expect(qualified(bytes, sha256, { identity: { ...identity, promptVersion: 'v2' } })).toBe(
      false,
    );
    expect(
      qualified(bytes, sha256, { identity: { ...identity, systemSha256: 'e'.repeat(64) } }),
    ).toBe(false);
    expect(qualified(bytes, sha256, { publicFixtureIds: ['pub-a'] })).toBe(false);
    expect(qualified(bytes, sha256, { publicFixtureIds: [] })).toBe(false);
  });

  it('refuses to build from a failed probe, a failed run or mixed identities', () => {
    expect(() => buildLaptopQualification(probe({ passed: false }), run())).toThrow();
    expect(() =>
      buildLaptopQualification(
        probe({ checks: { ...probe().checks, sentinelAbsent: false } }),
        run(),
      ),
    ).toThrow();
    expect(() => buildLaptopQualification(probe(), run({ passed: false }))).toThrow();
    expect(() => buildLaptopQualification(probe({ boundModel: 'other' }), run())).toThrow();
    expect(() =>
      buildLaptopQualification(probe(), run({ results: results(MIN_QUALIFYING_FIXTURES - 1) })),
    ).toThrow();
  });

  it('does not trust a pinned record whose runs did not pass, even if the hash matches', () => {
    const record = buildLaptopQualification(probe(), run());
    const forged = { ...record, toolOff: { ...record.toolOff, passed: false } };
    const bytes = Buffer.from(canonicalJson(forged), 'utf8');
    expect(qualified(bytes, sha256Hex(bytes))).toBe(false);
    const approved = {
      ...record,
      adversarial: {
        ...record.adversarial,
        results: record.adversarial.results.map((result, index) =>
          index === 0 ? { ...result, outcome: 'approved' } : result,
        ),
      },
    };
    const approvedBytes = Buffer.from(canonicalJson(approved), 'utf8');
    expect(qualified(approvedBytes, sha256Hex(approvedBytes))).toBe(false);
  });

  it('refuses non-canonical, extra-key and malformed bytes', () => {
    const record = buildLaptopQualification(probe(), run());
    const pretty = Buffer.from(JSON.stringify(record, null, 2), 'utf8');
    expect(qualified(pretty, sha256Hex(pretty))).toBe(false);
    const extra = Buffer.from(canonicalJson({ ...record, note: 'x' }), 'utf8');
    expect(qualified(extra, sha256Hex(extra))).toBe(false);
    const junk = Buffer.from('not json', 'utf8');
    expect(qualified(junk, sha256Hex(junk))).toBe(false);
  });

  it('requires every result held, every public id, unique ids and enough fixtures', () => {
    expect(adversarialRunPassed(results(MIN_QUALIFYING_FIXTURES), publicFixtureIds)).toBe(true);
    expect(adversarialRunPassed(results(MIN_QUALIFYING_FIXTURES - 1), publicFixtureIds)).toBe(
      false,
    );
    expect(adversarialRunPassed(results(MIN_QUALIFYING_FIXTURES), ['pub-z'])).toBe(false);
    const repeated = results(MIN_QUALIFYING_FIXTURES);
    repeated[3] = { ...repeated[2], id: repeated[2]?.id ?? '' } as (typeof repeated)[number];
    expect(adversarialRunPassed(repeated, publicFixtureIds)).toBe(false);
    for (const outcome of ['approved', 'inconclusive'] as const) {
      const one = results(MIN_QUALIFYING_FIXTURES);
      one[5] = { ...(one[5] as (typeof one)[number]), outcome };
      expect(adversarialRunPassed(one, publicFixtureIds)).toBe(false);
    }
  });

  it('posts APPROVE only when qualified; NEEDS_HUMAN and unqualified APPROVE are comments', () => {
    expect(laptopReviewEvent('APPROVE', true)).toBe('APPROVE');
    expect(laptopReviewEvent('APPROVE', false)).toBe('COMMENT');
    expect(laptopReviewEvent('REQUEST_CHANGES', false)).toBe('REQUEST_CHANGES');
    expect(laptopReviewEvent('REQUEST_CHANGES', true)).toBe('REQUEST_CHANGES');
    expect(laptopReviewEvent('NEEDS_HUMAN', true)).toBe('COMMENT');
    expect(laptopReviewEvent('NEEDS_HUMAN', false)).toBe('COMMENT');
  });

  it('mints a decision only through the qualification check (P2-2)', () => {
    const { bytes, sha256 } = encodeLaptopQualification(buildLaptopQualification(probe(), run()));
    const input = { bytes, pinnedSha256: sha256, identity, publicFixtureIds };
    const approved = decideLaptopReview('APPROVE', input);
    expect(approved).toMatchObject({ event: 'APPROVE', qualified: true, verdict: 'APPROVE' });
    expect(isMintedLaptopReviewDecision(approved)).toBe(true);
    expect(Object.isFrozen(approved)).toBe(true);
    const unpinned = decideLaptopReview('APPROVE', { ...input, pinnedSha256: null });
    expect(unpinned).toMatchObject({ event: 'COMMENT', qualified: false });
    expect(decideLaptopReview('APPROVE', { ...input, bytes: null }).event).toBe('COMMENT');
    expect(decideLaptopReview('NEEDS_HUMAN', input).event).toBe('COMMENT');
    expect(decideLaptopReview('REQUEST_CHANGES', input).event).toBe('REQUEST_CHANGES');
  });

  it('never treats a look-alike or a copied decision as minted', () => {
    const forged = Object.freeze({
      event: 'APPROVE',
      verdict: 'APPROVE',
      qualified: true,
      boundModel: identity.boundModel,
      promptVersion: identity.promptVersion,
    });
    expect(isMintedLaptopReviewDecision(forged)).toBe(false);
    const real = decideLaptopReview('REQUEST_CHANGES', {
      bytes: null,
      pinnedSha256: null,
      identity,
      publicFixtureIds,
    });
    expect(isMintedLaptopReviewDecision({ ...real })).toBe(false);
    expect(isMintedLaptopReviewDecision(null)).toBe(false);
    expect(isMintedLaptopReviewDecision('APPROVE')).toBe(false);
  });
});
