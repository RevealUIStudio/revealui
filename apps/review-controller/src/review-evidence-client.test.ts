import { describe, expect, it, vi } from 'vitest';
import { privateReviewEvidence, reviewEvidenceSha256 } from './review-evidence.js';
import { ReviewEvidenceClient } from './review-evidence-client.js';
import type { PullRequestSnapshot } from './snapshot.js';
import { REVIEW_CHECKLIST, REVIEW_LENSES } from './trusted-review-contract.js';
import type { ReviewDecision, ReviewHold } from './trusted-reviewer.js';

function fixture() {
  const snapshot = {
    repositoryId: 300,
    headRepositoryId: 300,
    headRepositoryFullName: 'RevealUIStudio/revealui',
    pullRequest: 7,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    manifest: { sha256: 'c'.repeat(64) },
  } as PullRequestSnapshot;
  const decision: ReviewDecision = {
    verdict: 'approve',
    summary: 'Reviewed evidence.',
    findings: [],
    assessments: REVIEW_LENSES.map((lens) => ({
      lens,
      assessment: {
        verdict: 'approve',
        confidence: 0.95,
        summary: 'Reviewed evidence.',
        findings: [],
        needs: [],
        checklist: Object.fromEntries(
          REVIEW_CHECKLIST.map((_, index) => [String(index + 1), 'Evidence assessed.']),
        ),
      },
    })),
  };
  const evidence = privateReviewEvidence(snapshot, decision, 'policy-v1', 'model-v1');
  const digest = reviewEvidenceSha256(evidence);
  const github = { createReviewerAuthenticationToken: vi.fn(() => 'aaa.bbb.ccc') };
  const fetchImpl = vi.fn(async () => Response.json({ evidenceSha256: digest }, { status: 201 }));
  const client = new ReviewEvidenceClient(
    'https://controller.example.test',
    github,
    'policy-v1',
    'model-v1',
    fetchImpl as typeof fetch,
  );
  return { snapshot, decision, evidence, digest, github, fetchImpl, client };
}

describe('private review evidence client', () => {
  it.each([
    'http://controller.example.test',
    'https://user:password@controller.example.test',
    'https://controller.example.test/path',
    'https://controller.example.test?redirect=other',
    'https://controller.example.test/#fragment',
  ])('rejects unsafe controller origin %s', (url) => {
    const { github } = fixture();
    expect(() => new ReviewEvidenceClient(url, github, 'policy-v1', 'model-v1')).toThrow(
      'invalid_review_controller_origin',
    );
    expect(github.createReviewerAuthenticationToken).not.toHaveBeenCalled();
  });
  it('sends evidence exclusively to the configured origin with App authentication and redirects disabled', async () => {
    const { client, snapshot, decision, digest, fetchImpl, github, evidence } = fixture();
    expect(await client.persist(snapshot, decision)).toBe(digest);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://controller.example.test/review/evidence/submit',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        signal: expect.any(AbortSignal),
        headers: { authorization: 'Bearer aaa.bbb.ccc', 'content-type': 'application/json' },
        body: JSON.stringify(evidence),
      }),
    );
    expect(github.createReviewerAuthenticationToken).toHaveBeenCalledOnce();
  });
  it('rejects incomplete assessment evidence before acquiring credentials or transmitting it', async () => {
    const { client, snapshot, decision, github, fetchImpl } = fixture();
    await expect(client.persist(snapshot, { ...decision, assessments: [] })).rejects.toThrow(
      'invalid_private_review_evidence',
    );
    expect(github.createReviewerAuthenticationToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([200, 401, 403, 404, 500, 307])(
    'fails durable persistence closed for HTTP %s',
    async (status) => {
      const { client, snapshot, decision, fetchImpl } = fixture();
      fetchImpl.mockResolvedValueOnce(new Response('', { status }));
      await expect(client.persist(snapshot, decision)).rejects.toThrow(
        'review_evidence_storage_unavailable',
      );
    },
  );
  it.each([
    {},
    { evidenceSha256: 'd'.repeat(64) },
    { evidenceSha256: 'a'.repeat(64), extra: true },
    null,
  ])('rejects malformed or mismatched durable acknowledgement %#', async (body) => {
    const { client, snapshot, decision, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(Response.json(body, { status: 201 }));
    await expect(client.persist(snapshot, decision)).rejects.toThrow(
      'review_evidence_acknowledgement_mismatch',
    );
  });
  it('requires acknowledgement to contain only the exact persisted digest', async () => {
    const { client, snapshot, decision, digest, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(
      Response.json({ evidenceSha256: digest, extra: true }, { status: 201 }),
    );
    await expect(client.persist(snapshot, decision)).rejects.toThrow(
      'review_evidence_acknowledgement_mismatch',
    );
  });
  it('normalizes transport and credential-provider outages without exposing their messages', async () => {
    const { client, snapshot, decision, fetchImpl, github } = fixture();
    fetchImpl.mockRejectedValueOnce(new Error('Sensitive transport diagnostic.'));
    await expect(client.persist(snapshot, decision)).rejects.toThrow(
      'review_evidence_storage_unavailable',
    );
    github.createReviewerAuthenticationToken.mockImplementationOnce(() => {
      throw new Error('Sensitive key diagnostic.');
    });
    await expect(client.persist(snapshot, decision)).rejects.toThrow(
      'review_evidence_storage_unavailable',
    );
  });
  it('bounds and cancels streamed response data before buffering an oversized document', async () => {
    const { client, snapshot, decision, fetchImpl } = fixture();
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel,
    });
    fetchImpl.mockResolvedValueOnce(new Response(stream, { status: 201 }));
    await expect(client.persist(snapshot, decision)).rejects.toThrow(
      'invalid_review_evidence_response',
    );
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('rejects malformed response JSON rather than acknowledging a review', async () => {
    const { client, snapshot, decision, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response('not JSON', { status: 201 }));
    await expect(client.persist(snapshot, decision)).rejects.toThrow(
      'invalid_review_evidence_response',
    );
  });
  it('verifies a durable evidence digest and the exact current binding despite database key ordering', async () => {
    const { client, snapshot, evidence, digest, fetchImpl, github } = fixture();
    const reorder = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reorder)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, item]) => [key, reorder(item)]),
            )
          : value;
    fetchImpl.mockResolvedValueOnce(Response.json(reorder(evidence)));
    expect(await client.verify(digest, snapshot)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://controller.example.test/review/evidence/${digest}`,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: expect.objectContaining({ authorization: 'Bearer aaa.bbb.ccc' }),
      }),
    );
    expect(github.createReviewerAuthenticationToken).toHaveBeenCalledOnce();
  });
  it('does not fetch malformed evidence references and treats missing evidence as ineligible', async () => {
    const { client, snapshot, digest, fetchImpl } = fixture();
    expect(await client.verify('not-a-digest', snapshot)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await client.verify(digest, snapshot)).toBe(false);
  });
  it('does not treat verification outages as missing evidence or approval', async () => {
    const { client, snapshot, digest, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(client.verify(digest, snapshot)).rejects.toThrow(
      'review_evidence_storage_unavailable',
    );
  });
  it('rejects digest tampering, missing assessments, additional envelope fields, and stale binding', async () => {
    const { client, snapshot, evidence, digest, fetchImpl } = fixture();
    for (const changed of [
      { ...evidence, decision: { ...evidence.decision, summary: 'Tampered.' } },
      { ...evidence, decision: { ...evidence.decision, assessments: [] } },
      { ...evidence, extra: true },
    ]) {
      fetchImpl.mockResolvedValueOnce(Response.json(changed));
      expect(await client.verify(digest, snapshot)).toBe(false);
    }
    fetchImpl.mockResolvedValueOnce(Response.json(evidence));
    expect(await client.verify(digest, { ...snapshot, baseSha: 'd'.repeat(40) })).toBe(false);
    fetchImpl.mockResolvedValueOnce(Response.json(evidence));
    expect(await client.verify(digest, { ...snapshot, headRepositoryId: 301 })).toBe(false);
  });
});

describe('private HOLD evidence client', () => {
  it('durably stores held prefixes but never verifies them for native-review idempotency', async () => {
    const { client, snapshot, evidence, fetchImpl } = fixture();
    const hold: ReviewHold = {
      verdict: 'hold',
      reason: 'review_model_unavailable',
      assessments: [],
    };
    const heldEvidence = { ...evidence, decision: hold };
    const digest = reviewEvidenceSha256(heldEvidence);
    fetchImpl.mockResolvedValueOnce(Response.json({ evidenceSha256: digest }, { status: 201 }));
    expect(await client.persist(snapshot, hold)).toBe(digest);
    fetchImpl.mockResolvedValueOnce(Response.json(heldEvidence));
    expect(await client.verify(digest, snapshot)).toBe(false);
  });
  it('does not treat a private HOLD-storage outage as a persisted result', async () => {
    const { client, snapshot, fetchImpl } = fixture();
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(
      client.persist(snapshot, {
        verdict: 'hold',
        reason: 'review_model_unavailable',
        assessments: [],
      }),
    ).rejects.toThrow('review_evidence_storage_unavailable');
  });
});
