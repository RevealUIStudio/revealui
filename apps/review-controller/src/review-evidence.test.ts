import { describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from './__tests__/database.js';
import { PostgresWebhookInbox } from './inbox.js';
import {
  authenticateReviewerApp,
  privateReviewEvidence,
  reviewEvidenceSha256,
  validPrivateReviewDecision,
  validPrivateReviewHold,
  validPrivateReviewOutcome,
} from './review-evidence.js';
import type { PullRequestSnapshot } from './snapshot.js';
import { REVIEW_CHECKLIST, REVIEW_LENSES, REVIEW_MAX_ATTEMPTS } from './trusted-review-contract.js';
import type { Assessment, ReviewDecision, ReviewHold } from './trusted-reviewer.js';

function assessment(overrides: Partial<Assessment> = {}): Assessment {
  return {
    verdict: 'approve',
    summary: 'Reviewed supplied evidence.',
    findings: [],
    confidence: 0.95,
    needs: [],
    checklist: Object.fromEntries(
      REVIEW_CHECKLIST.map((_, index) => [String(index + 1), 'Evidence inspected.']),
    ),
    ...overrides,
  };
}
function decision(): ReviewDecision {
  return {
    verdict: 'approve',
    summary: 'Trusted review completed.',
    findings: [],
    assessments: REVIEW_LENSES.map((lens) => ({ lens, assessment: assessment() })),
  };
}
function evidence() {
  return privateReviewEvidence(
    {
      repositoryId: 1234,
      headRepositoryId: 1234,
      headRepositoryFullName: 'RevealUIStudio/revealui',
      pullRequest: 7,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      manifest: { sha256: 'c'.repeat(64) },
    } as PullRequestSnapshot,
    decision(),
    'policy-v1',
    'model-v1',
  );
}
function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, item]) => [key, reordered(item)]),
    );
  return value;
}

describe('private review evidence', () => {
  it('keeps evidence hashes stable when nested JSON object keys are reordered', () => {
    const original = evidence();
    const changedOrder = reordered(original) as typeof original;
    expect(JSON.stringify(changedOrder)).not.toBe(JSON.stringify(original));
    expect(reviewEvidenceSha256(changedOrder)).toBe(reviewEvidenceSha256(original));
    changedOrder.decision.assessments?.reverse();
    expect(reviewEvidenceSha256(changedOrder)).not.toBe(reviewEvidenceSha256(original));
  });
  it('preserves the evidence hash through the maintained PostgreSQL JSONB inbox', async () => {
    const database = await createTestDatabase();
    try {
      const inbox = new PostgresWebhookInbox(database.db);
      const original = evidence();
      const digest = reviewEvidenceSha256(original);
      await inbox.enqueue({
        deliveryId: `review-evidence-${digest}`,
        event: 'trusted_review_evidence',
        repositoryId: 1234,
        installationId: 9876,
        receivedAt: '2026-10-09T12:00:00.000Z',
        payload: original as unknown as Record<string, unknown>,
      });
      const stored = await inbox.findReviewEvidence(digest);
      expect(stored).not.toBeNull();
      expect(validPrivateReviewDecision(stored?.decision)).toBe(true);
      expect(reviewEvidenceSha256(stored!)).toBe(digest);
    } finally {
      await database.client.close();
    }
  });
  it('accepts only ordered complete approval lenses and bounded uncertain retries', () => {
    const value = decision();
    expect(validPrivateReviewDecision(value)).toBe(true);
    value.assessments?.unshift({
      lens: REVIEW_LENSES[0],
      assessment: assessment({ verdict: 'uncertain', needs: ['Missing caller context.'] }),
    });
    expect(validPrivateReviewDecision(value)).toBe(true);
    expect(
      validPrivateReviewDecision({ ...value, assessments: value.assessments?.slice(1, 2) }),
    ).toBe(false);
    expect(
      validPrivateReviewDecision({
        ...value,
        assessments: [...(value.assessments ?? [])].reverse(),
      }),
    ).toBe(false);
    expect(
      validPrivateReviewDecision({
        ...value,
        assessments: Array.from({ length: REVIEW_MAX_ATTEMPTS + 1 }, () => ({
          lens: REVIEW_LENSES[0],
          assessment: assessment({ verdict: 'uncertain' }),
        })),
      }),
    ).toBe(false);
  });
  it('never accepts approval after a rejection, finding, unmet need or low confidence', () => {
    for (const override of [
      { verdict: 'request_changes' as const },
      { findings: ['Blocking issue.'] },
      { confidence: 0.4 },
      { needs: ['Missing context.'] },
    ]) {
      const value = decision();
      value.assessments![0]!.assessment = assessment(override);
      expect(validPrivateReviewDecision(value)).toBe(false);
    }
    const rejecting = {
      lens: REVIEW_LENSES[0],
      assessment: assessment({ verdict: 'request_changes', findings: ['Blocking issue.'] }),
    };
    expect(
      validPrivateReviewDecision({
        verdict: 'request_changes',
        summary: 'Changes needed.',
        findings: ['Blocking issue.'],
        assessments: [rejecting],
      }),
    ).toBe(true);
    expect(
      validPrivateReviewDecision({
        verdict: 'request_changes',
        summary: 'Changes needed.',
        findings: ['Different issue.'],
        assessments: [rejecting],
      }),
    ).toBe(false);
  });
});

describe('reviewer App authentication', () => {
  const token = 'Bearer aaa.bbb.ccc';
  it('uses GitHub authenticated identity rather than caller JWT claims', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ id: 99 }));
    expect(await authenticateReviewerApp(token, 99, fetchImpl as typeof fetch)).toBe(true);
    expect(await authenticateReviewerApp(token, 100, fetchImpl as typeof fetch)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.github.com/app',
      expect.objectContaining({
        redirect: 'error',
        headers: expect.objectContaining({ authorization: token }),
      }),
    );
  });
  it('rejects absent, malformed, oversized tokens and invalid configured identities without network calls', async () => {
    const fetchImpl = vi.fn();
    for (const input of [
      undefined,
      'Bearer aaa',
      'Basic aaa.bbb.ccc',
      `Bearer ${'a'.repeat(17000)}`,
    ])
      expect(await authenticateReviewerApp(input, 99, fetchImpl)).toBe(false);
    expect(await authenticateReviewerApp(token, NaN, fetchImpl)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('fails closed for expired authentication, provider outages, malformed identity and redirects', async () => {
    for (const status of [401, 403])
      expect(
        await authenticateReviewerApp(
          token,
          99,
          vi.fn(async () => new Response('', { status })) as typeof fetch,
        ),
      ).toBe(false);
    for (const response of [
      new Response('', { status: 500 }),
      new Response('invalid json'),
      Response.json(null),
      Response.json({ id: 99, data: 'x'.repeat(65536) }),
    ])
      await expect(
        authenticateReviewerApp(token, 99, vi.fn(async () => response) as typeof fetch),
      ).rejects.toThrow();
    await expect(
      authenticateReviewerApp(
        token,
        99,
        vi.fn(async () => {
          throw new Error('network failed');
        }) as typeof fetch,
      ),
    ).rejects.toThrow();
  });
});

describe('private unfinished review outcomes', () => {
  function uncertain(): ReviewHold {
    return {
      verdict: 'hold',
      reason: 'review_model_uncertain',
      assessments: Array.from({ length: REVIEW_MAX_ATTEMPTS }, () => ({
        lens: REVIEW_LENSES[0],
        assessment: assessment({
          verdict: 'uncertain',
          needs: ['Private missing ownership context.'],
        }),
      })),
    };
  }
  it('preserves actionable uncertain needs privately without making HOLD a review decision', () => {
    const hold = uncertain();
    expect(validPrivateReviewHold(hold)).toBe(true);
    expect(validPrivateReviewOutcome(hold)).toBe(true);
    expect(validPrivateReviewDecision(hold)).toBe(false);
    const original = evidence();
    const heldEvidence = { ...original, decision: hold };
    expect(reviewEvidenceSha256(reordered(heldEvidence) as typeof heldEvidence)).toBe(
      reviewEvidenceSha256(heldEvidence),
    );
    expect(heldEvidence.decision.assessments[0]?.assessment.needs).toEqual([
      'Private missing ownership context.',
    ]);
  });
  it('accepts a transport failure only as a bounded unfinished assessment prefix', () => {
    expect(
      validPrivateReviewHold({
        verdict: 'hold',
        reason: 'review_model_unavailable',
        assessments: [],
      }),
    ).toBe(true);
    const samples = decision().assessments!;
    expect(
      validPrivateReviewHold({
        verdict: 'hold',
        reason: 'review_model_http_429',
        assessments: samples.slice(0, 1),
      }),
    ).toBe(true);
    expect(
      validPrivateReviewHold({
        verdict: 'hold',
        reason: 'invalid_model_response',
        assessments: [
          ...samples.slice(0, 1),
          {
            lens: REVIEW_LENSES[1],
            assessment: assessment({ verdict: 'uncertain', needs: ['Missing private caller.'] }),
          },
        ],
      }),
    ).toBe(true);
  });
  it('rejects forged, decisive, excessive or completed assessment prefixes and uncoded reasons', () => {
    const hold = uncertain();
    for (const invalid of [
      { ...hold, reason: 'Sensitive raw provider error.' },
      { ...hold, extra: true },
      { ...hold, assessments: [] },
      { ...hold, assessments: hold.assessments.slice(0, 1) },
      { ...hold, reason: 'review_model_unavailable' },
      { ...hold, assessments: [...hold.assessments, hold.assessments[0]] },
      { ...hold, reason: 'review_model_unavailable', assessments: decision().assessments },
      {
        ...hold,
        reason: 'review_model_unavailable',
        assessments: [
          {
            lens: REVIEW_LENSES[0],
            assessment: assessment({
              verdict: 'request_changes',
              findings: ['Blocking private issue.'],
            }),
          },
        ],
      },
      {
        ...hold,
        reason: 'review_model_unavailable',
        assessments: [
          {
            lens: REVIEW_LENSES[0],
            assessment: assessment({ findings: ['Blocking private issue.'] }),
          },
        ],
      },
      {
        ...hold,
        reason: 'review_model_unavailable',
        assessments: [decision().assessments![0], decision().assessments![0]],
      },
    ])
      expect(validPrivateReviewOutcome(invalid)).toBe(false);
  });
  it('round-trips a held outcome through the private JSONB inbox with its needs intact', async () => {
    const database = await createTestDatabase();
    try {
      const inbox = new PostgresWebhookInbox(database.db);
      const heldEvidence = { ...evidence(), decision: uncertain() };
      const digest = reviewEvidenceSha256(heldEvidence);
      await inbox.enqueue({
        deliveryId: `review-evidence-${digest}`,
        event: 'trusted_review_evidence',
        repositoryId: 1234,
        installationId: 9876,
        receivedAt: '2026-10-09T12:00:00.000Z',
        payload: heldEvidence as unknown as Record<string, unknown>,
      });
      const stored = await inbox.findReviewEvidence(digest);
      expect(validPrivateReviewHold(stored?.decision)).toBe(true);
      expect(validPrivateReviewDecision(stored?.decision)).toBe(false);
      expect(reviewEvidenceSha256(stored!)).toBe(digest);
      expect(stored?.decision.assessments?.[0]?.assessment.needs).toEqual([
        'Private missing ownership context.',
      ]);
    } finally {
      await database.client.close();
    }
  });
});
