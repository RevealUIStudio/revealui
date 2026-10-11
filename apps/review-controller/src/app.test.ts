import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createReviewControllerApp } from './app.js';
import type { WebhookInbox } from './inbox.js';
import { privateReviewEvidence, reviewEvidenceSha256 } from './review-evidence.js';
import type { PullRequestSnapshot } from './snapshot.js';
import { REVIEW_CHECKLIST, REVIEW_LENSES } from './trusted-review-contract.js';
import type { ReviewDecision } from './trusted-reviewer.js';

const secret = 's'.repeat(40);
const eventBody = JSON.stringify({
  action: 'opened',
  repository: { id: 1234, full_name: 'RevealUIStudio/revealui' },
  installation: { id: 9876 },
  pull_request: { number: 3054 },
});
const headers = {
  'content-type': 'application/json',
  'x-github-event': 'pull_request',
  'x-github-delivery': '123e4567-e89b-12d3-a456-426614174000',
  'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(eventBody).digest('hex')}`,
};

function fixture(repositoryId = '1234') {
  const inbox: Pick<WebhookInbox, 'enqueue' | 'ready'> = {
    enqueue: vi.fn(async () => ({ inserted: true })),
    ready: vi.fn(async () => undefined),
  };
  const app = createReviewControllerApp({
    inbox,
    env: {
      GITHUB_WEBHOOK_SECRET: secret,
      GITHUB_REPOSITORY_ID: repositoryId,
      GITHUB_INSTALLATION_ID: '9876',
      GITHUB_APP_ID: '5230487',
    },
    now: () => new Date('2026-10-06T12:00:00.000Z'),
  });
  return { app, inbox };
}

describe('review controller webhook intake', () => {
  it('acknowledges a signed irrelevant check action without queueing it', async () => {
    const { app, inbox } = fixture();
    const body = JSON.stringify({
      action: 'created',
      repository: { id: 1234, full_name: 'RevealUIStudio/revealui' },
      installation: { id: 9876 },
      check_run: { id: 1 },
    });
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers: {
        ...headers,
        'x-github-event': 'check_run',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true, ignored: true });
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('rejects an irrelevant check action from another repository', async () => {
    const { app, inbox } = fixture();
    const body = JSON.stringify({
      action: 'created',
      repository: { id: 9999, full_name: 'other/repo' },
      installation: { id: 9876 },
      check_run: { id: 1 },
    });
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers: {
        ...headers,
        'x-github-event': 'check_run',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    expect(response.status).toBe(403);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('acknowledges this App installation event without queueing it', async () => {
    const { app, inbox } = fixture();
    const body = JSON.stringify({
      action: 'new_permissions_accepted',
      installation: { id: 9876, app_id: 5230487 },
    });
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers: {
        ...headers,
        'x-github-event': 'installation',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true, ignored: true });
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('acknowledges a signed ping for this App without queueing it', async () => {
    const { app, inbox } = fixture();
    const body = JSON.stringify({ hook_id: 11, hook: { id: 11, type: 'App', app_id: 5230487 } });
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers: {
        ...headers,
        'x-github-event': 'ping',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('rejects a signed ping for another App', async () => {
    const { app, inbox } = fixture();
    const body = JSON.stringify({ hook_id: 11, hook: { id: 11, type: 'App', app_id: 1 } });
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers: {
        ...headers,
        'x-github-event': 'ping',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    expect(response.status).toBe(403);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('durably enqueues only authenticated, allowlisted GitHub deliveries', async () => {
    const { app, inbox } = fixture();
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers,
      body: eventBody,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true, duplicate: false });
    expect(inbox.enqueue).toHaveBeenCalledOnce();
  });

  it('does not queue a delivery from another repository', async () => {
    const { app, inbox } = fixture('9876');
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers,
      body: eventBody,
    });
    expect(response.status).toBe(403);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('does not queue a delivery from another App installation', async () => {
    const { app, inbox } = fixture();
    const body = JSON.stringify({ ...JSON.parse(eventBody), installation: { id: 1122 } });
    const signedHeaders = {
      ...headers,
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    };
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers: signedHeaders,
      body,
    });
    expect(response.status).toBe(403);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });

  it('returns 503 when durable inbox insertion fails so GitHub retries', async () => {
    const { app, inbox } = fixture();
    vi.mocked(inbox.enqueue).mockRejectedValueOnce(new Error('database unavailable'));
    const response = await app.request('/github/webhook', {
      method: 'POST',
      headers,
      body: eventBody,
    });
    expect(response.status).toBe(503);
    expect(inbox.enqueue).toHaveBeenCalledOnce();
  });
});

describe('authenticated private evidence intake', () => {
  function evidenceFixture(allowedHeadRepositories?: string) {
    const snapshot = {
      repositoryId: 1234,
      headRepositoryId: 1234,
      headRepositoryFullName: 'RevealUIStudio/revealui',
      pullRequest: 7,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      state: 'open',
      draft: false,
      manifest: { sha256: 'c'.repeat(64) },
    } as PullRequestSnapshot;
    const decision: ReviewDecision = {
      verdict: 'approve',
      summary: 'Private review detail.',
      findings: [],
      assessments: REVIEW_LENSES.map((lens) => ({
        lens,
        assessment: {
          verdict: 'approve',
          summary: 'Private assessment.',
          findings: [],
          confidence: 0.95,
          needs: [],
          checklist: Object.fromEntries(
            REVIEW_CHECKLIST.map((_, index) => [String(index + 1), 'Private supporting evidence.']),
          ),
        },
      })),
    };
    const evidence = privateReviewEvidence(snapshot, decision, 'policy-v1', 'model-v1');
    const inbox = {
      enqueue: vi.fn(async () => ({ inserted: true })),
      ready: vi.fn(async () => undefined),
      findReviewEvidence: vi.fn(async (): Promise<typeof evidence | null> => evidence),
    };
    const authenticate = vi.fn(async (token: string | undefined) => token === 'Bearer aaa.bbb.ccc');
    const getSnapshot = vi.fn(async () => snapshot);
    const getPullRequestMetadata = vi.fn(
      async (): Promise<Record<string, unknown>> => ({
        number: 7,
        base: { repo: { id: 1234, full_name: 'RevealUIStudio/revealui' } },
      }),
    );
    const app = createReviewControllerApp({
      inbox,
      env: {
        GITHUB_REPOSITORY_ID: '1234',
        GITHUB_REPOSITORY_FULL_NAME: 'RevealUIStudio/revealui',
        ...(allowedHeadRepositories
          ? { REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES: allowedHeadRepositories }
          : {}),
        GITHUB_INSTALLATION_ID: '9876',
        GITHUB_REVIEWER_APP_ID: '99',
      },
      reviewEvidence: {
        inbox,
        authenticate,
        getSnapshot,
        getPullRequestMetadata,
        policyVersion: 'policy-v1',
        model: 'model-v1',
      },
    });
    const submit = (value: unknown = evidence, token = 'Bearer aaa.bbb.ccc') =>
      app.request('/review/evidence/submit', {
        method: 'POST',
        headers: { authorization: token, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
    return {
      app,
      inbox,
      authenticate,
      getSnapshot,
      getPullRequestMetadata,
      snapshot,
      evidence,
      submit,
    };
  }
  it('authenticates both evidence submission and private retrieval before any data access', async () => {
    const { app, inbox, getSnapshot, getPullRequestMetadata, submit } = evidenceFixture();
    expect((await submit(undefined, 'Bearer impostor')).status).toBe(401);
    expect((await app.request(`/review/evidence/${'a'.repeat(64)}`)).status).toBe(401);
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(getPullRequestMetadata).not.toHaveBeenCalled();
    expect(inbox.enqueue).not.toHaveBeenCalled();
    expect(inbox.findReviewEvidence).not.toHaveBeenCalled();
  });
  it('returns only the committed digest after durable private evidence insertion', async () => {
    const { submit, inbox, evidence, authenticate } = evidenceFixture();
    const response = await submit();
    expect(response.status).toBe(201);
    const digest = reviewEvidenceSha256(evidence);
    expect(await response.json()).toEqual({ evidenceSha256: digest });
    expect(authenticate).toHaveBeenCalledWith('Bearer aaa.bbb.ccc', 99);
    expect(inbox.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryId: `review-evidence-${digest}`,
        event: 'trusted_review_evidence',
        repositoryId: 1234,
        installationId: 9876,
        payload: evidence,
      }),
    );
  });
  it('does not acknowledge evidence before a successful durable write', async () => {
    const { submit, inbox } = evidenceFixture();
    inbox.enqueue.mockRejectedValueOnce(new Error('Sensitive database diagnostics.'));
    const response = await submit();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'review_evidence_unavailable' });
  });
  it('rejects stale bindings, drafts, closed requests and repository mismatch', async () => {
    for (const changed of [
      { headSha: 'd'.repeat(40) },
      { baseSha: 'e'.repeat(40) },
      { repositoryId: 5678 },
      { draft: true },
      { state: 'closed' },
    ]) {
      const { snapshot, submit, inbox } = evidenceFixture();
      Object.assign(snapshot, changed);
      expect((await submit()).status).toBe(409);
      expect(inbox.enqueue).not.toHaveBeenCalled();
    }
  });
  it('rejects malformed binding envelopes and incomplete model evidence without storing it', async () => {
    const { submit, inbox, evidence } = evidenceFixture();
    expect((await submit({ ...evidence, extra: true })).status).toBe(400);
    expect(
      (await submit({ binding: { pullRequest: -1 }, decision: evidence.decision })).status,
    ).toBe(400);
    const incomplete = { ...evidence, decision: { ...evidence.decision, assessments: [] } };
    const response = await submit(incomplete);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });
  it('serves private evidence only to the authenticated reviewer and handles missing evidence safely', async () => {
    const { app, inbox, evidence } = evidenceFixture();
    const digest = reviewEvidenceSha256(evidence);
    const headers = { authorization: 'Bearer aaa.bbb.ccc' };
    const response = await app.request(`/review/evidence/${digest}`, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(evidence);
    expect((await app.request('/review/evidence/not-a-digest', { headers })).status).toBe(400);
    inbox.findReviewEvidence.mockResolvedValueOnce(null);
    expect((await app.request(`/review/evidence/${digest}`, { headers })).status).toBe(404);
    inbox.findReviewEvidence.mockRejectedValueOnce(new Error('Sensitive database diagnostics.'));
    const unavailable = await app.request(`/review/evidence/${digest}`, { headers });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'review_evidence_unavailable' });
  });
  it('stores and retrieves authenticated bound HOLD evidence privately without marking it as approval', async () => {
    const { app, submit, inbox, evidence } = evidenceFixture();
    const heldEvidence = {
      ...evidence,
      decision: { verdict: 'hold' as const, reason: 'review_model_unavailable', assessments: [] },
    };
    const digest = reviewEvidenceSha256(heldEvidence);
    const response = await submit(heldEvidence);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ evidenceSha256: digest });
    expect(inbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({ payload: heldEvidence }));
    inbox.findReviewEvidence.mockResolvedValueOnce(heldEvidence as never);
    const retrieved = await app.request(`/review/evidence/${digest}`, {
      headers: { authorization: 'Bearer aaa.bbb.ccc' },
    });
    expect(retrieved.status).toBe(200);
    expect(await retrieved.json()).toEqual(heldEvidence);
  });
  it('rejects HOLD that disguises completed approval evidence', async () => {
    const { submit, inbox, evidence } = evidenceFixture();
    const response = await submit({
      ...evidence,
      decision: {
        verdict: 'hold',
        reason: 'review_model_unavailable',
        assessments: evidence.decision.assessments,
      },
    });
    expect(response.status).toBe(400);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });
  it('retains original HOLD binding and needs when current PR advances, closes, or becomes draft', async () => {
    const { evidence, submit, inbox, snapshot, getSnapshot, getPullRequestMetadata } =
      evidenceFixture();
    const sample = evidence.decision.assessments![0]!;
    const heldEvidence = {
      ...evidence,
      decision: {
        verdict: 'hold' as const,
        reason: 'review_model_unavailable',
        assessments: [
          {
            ...sample,
            assessment: {
              ...sample.assessment,
              verdict: 'uncertain' as const,
              needs: ['Private original tenant context missing.'],
            },
          },
        ],
      },
    };
    snapshot.headSha = 'd'.repeat(40);
    snapshot.baseSha = 'e'.repeat(40);
    snapshot.state = 'closed';
    snapshot.draft = true;
    getPullRequestMetadata.mockResolvedValueOnce({
      number: 7,
      state: 'closed',
      draft: true,
      base: { repo: { id: 1234, full_name: 'RevealUIStudio/revealui' } },
      head: { sha: snapshot.headSha, repo: { id: 9999, full_name: 'unsupported-head/revealui' } },
    });
    const response = await submit(heldEvidence);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ evidenceSha256: reviewEvidenceSha256(heldEvidence) });
    expect(inbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({ payload: heldEvidence }));
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(heldEvidence.binding.headSha).toBe('a'.repeat(40));
    expect(heldEvidence.binding.baseSha).toBe('b'.repeat(40));
  });
  it('retains historical HOLD when current snapshot would exceed review limits', async () => {
    const { evidence, submit, inbox, getSnapshot } = evidenceFixture();
    getSnapshot.mockRejectedValueOnce(new Error('review_file_limit'));
    const heldEvidence = {
      ...evidence,
      decision: { verdict: 'hold' as const, reason: 'review_model_unavailable', assessments: [] },
    };
    expect((await submit(heldEvidence)).status).toBe(201);
    expect(inbox.enqueue).toHaveBeenCalledOnce();
    expect(getSnapshot).not.toHaveBeenCalled();
  });
  it('keeps final review outcomes subject to full current-snapshot verification', async () => {
    const { evidence, submit, inbox, snapshot, getPullRequestMetadata, getSnapshot } =
      evidenceFixture();
    snapshot.headSha = 'd'.repeat(40);
    expect((await submit(evidence)).status).toBe(409);
    expect(getSnapshot).toHaveBeenCalledOnce();
    expect(getPullRequestMetadata).not.toHaveBeenCalled();
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });
  it('rejects historical HOLD with foreign, malformed, or differently configured original bindings', async () => {
    const { evidence, submit, inbox, getPullRequestMetadata } = evidenceFixture();
    const hold = { verdict: 'hold' as const, reason: 'review_model_unavailable', assessments: [] };
    for (const changed of [
      { repositoryId: 9999 },
      { headRepositoryId: 9999 },
      { headRepositoryFullName: 'other/revealui' },
      { headSha: 'not-a-sha' },
      { baseSha: 'not-a-sha' },
      { manifestSha256: 'not-a-digest' },
      { policyVersion: 'other-policy' },
      { model: 'other-model' },
      { version: 2 },
      { extra: true },
    ])
      expect(
        (await submit({ binding: { ...evidence.binding, ...changed }, decision: hold })).status,
      ).toBe(409);
    expect(getPullRequestMetadata).not.toHaveBeenCalled();
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });
  it('checks existing upstream PR metadata scope and original protected fork allowlist for HOLD', async () => {
    const { evidence, submit, inbox, getPullRequestMetadata } = evidenceFixture(
      JSON.stringify([{ id: 4321, fullName: 'approved-publisher/revealui' }]),
    );
    const heldEvidence = {
      binding: {
        ...evidence.binding,
        headRepositoryId: 4321,
        headRepositoryFullName: 'approved-publisher/revealui',
      },
      decision: { verdict: 'hold' as const, reason: 'review_model_unavailable', assessments: [] },
    };
    expect((await submit(heldEvidence)).status).toBe(201);
    inbox.enqueue.mockClear();
    for (const metadata of [
      { number: 8, base: { repo: { id: 1234, full_name: 'RevealUIStudio/revealui' } } },
      { number: 7, base: { repo: { id: 9999, full_name: 'RevealUIStudio/revealui' } } },
      { number: 7, base: { repo: { id: 1234, full_name: 'other/revealui' } } },
    ]) {
      getPullRequestMetadata.mockResolvedValueOnce(metadata);
      expect((await submit(heldEvidence)).status).toBe(403);
    }
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });
  it('fails closed when authenticated identity verification is unavailable', async () => {
    const { authenticate, submit, inbox } = evidenceFixture();
    authenticate.mockRejectedValueOnce(new Error('Provider unavailable.'));
    expect((await submit()).status).toBe(503);
    expect(inbox.enqueue).not.toHaveBeenCalled();
  });
});
