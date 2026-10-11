import {
  isSupportedReviewHeadRepository,
  parseReviewHeadRepositories,
} from '@revealui/security/review-receipt';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { WebhookInbox } from './inbox.js';
import {
  authenticateReviewerApp,
  type PrivateReviewEvidence,
  privateReviewEvidence,
  reviewEvidenceSha256,
  validPrivateReviewHold,
  validPrivateReviewOutcome,
} from './review-evidence.js';
import type { PullRequestSnapshot } from './snapshot.js';
import {
  matchesTrustedReviewBindingValue,
  trustedReviewBinding,
  validTrustedReviewBinding,
} from './trusted-review-binding.js';
import type { PrivateReviewOutcome } from './trusted-reviewer.js';
import { MAX_WEBHOOK_BYTES, verifyGitHubWebhook } from './webhook.js';

export function createReviewControllerApp(input: {
  inbox: Pick<WebhookInbox, 'enqueue' | 'ready'>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  reviewEvidence?: {
    inbox: Pick<WebhookInbox, 'enqueue' | 'findReviewEvidence'>;
    getSnapshot: (number: number) => Promise<PullRequestSnapshot>;
    getPullRequestMetadata: (number: number) => Promise<Record<string, unknown>>;
    policyVersion: string;
    model: string;
    authenticate?: (token: string | undefined, appId: number) => Promise<boolean>;
  };
}): Hono {
  const env = input.env ?? process.env;
  const app = new Hono();
  app.get('/health/live', (c) => c.json({ ok: true, service: 'review-controller' }));
  app.get('/health/ready', async (c) => {
    try {
      await input.inbox.ready();
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  app.use('/review/evidence/*', async (c, next) => {
    if (!input.reviewEvidence) return c.json({ error: 'evidence_intake_unconfigured' }, 503);
    try {
      if (
        !(await (input.reviewEvidence.authenticate ?? authenticateReviewerApp)(
          c.req.header('authorization'),
          Number(env.GITHUB_REVIEWER_APP_ID),
        ))
      )
        return c.json({ error: 'reviewer_not_allowed' }, 401);
    } catch {
      return c.json({ error: 'reviewer_authentication_unavailable' }, 503);
    }
    return next();
  });
  app.post('/review/evidence/submit', bodyLimit({ maxSize: MAX_WEBHOOK_BYTES }), async (c) => {
    const service = input.reviewEvidence;
    if (!service) return c.json({ error: 'evidence_intake_unconfigured' }, 503);
    try {
      const value = (await c.req.json()) as {
        binding: { pullRequest: number };
        decision: PrivateReviewOutcome;
      };
      if (
        !value ||
        Object.keys(value).sort().join(',') !== 'binding,decision' ||
        !Number.isSafeInteger(value.binding?.pullRequest) ||
        value.binding.pullRequest <= 0
      )
        return c.json({ error: 'invalid_review_evidence' }, 400);
      if (!validPrivateReviewOutcome(value.decision))
        return c.json({ error: 'invalid_review_evidence' }, 400);
      let evidence: PrivateReviewEvidence;
      if (validPrivateReviewHold(value.decision)) {
        const binding = value.binding;
        if (
          !validTrustedReviewBinding(binding) ||
          binding.repositoryId !== Number(env.GITHUB_REPOSITORY_ID) ||
          binding.policyVersion !== service.policyVersion ||
          binding.model !== service.model ||
          !isSupportedReviewHeadRepository({
            repositoryId: Number(env.GITHUB_REPOSITORY_ID),
            repositoryFullName: env.GITHUB_REPOSITORY_FULL_NAME ?? '',
            headRepositoryId: binding.headRepositoryId,
            headRepositoryFullName: binding.headRepositoryFullName,
            allowedHeadRepositories: parseReviewHeadRepositories(
              env.REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES,
            ),
          })
        )
          return c.json({ error: 'review_snapshot_mismatch' }, 409);
        const metadata = await service.getPullRequestMetadata(binding.pullRequest);
        const base = metadata.base as { repo?: { id?: unknown; full_name?: unknown } } | undefined;
        if (
          metadata.number !== binding.pullRequest ||
          base?.repo?.id !== binding.repositoryId ||
          base.repo.full_name !== env.GITHUB_REPOSITORY_FULL_NAME
        )
          return c.json({ error: 'review_repository_scope_mismatch' }, 403);
        // Retain the authenticated historical claim exactly; HOLD never grants authority.
        evidence = { binding, decision: value.decision };
      } else {
        const snapshot = await service.getSnapshot(value.binding.pullRequest);
        if (
          snapshot.repositoryId !== Number(env.GITHUB_REPOSITORY_ID) ||
          snapshot.state !== 'open' ||
          snapshot.draft ||
          !matchesTrustedReviewBindingValue(
            value.binding,
            trustedReviewBinding(snapshot, service.policyVersion, service.model),
          )
        )
          return c.json({ error: 'review_snapshot_mismatch' }, 409);
        evidence = privateReviewEvidence(
          snapshot,
          value.decision,
          service.policyVersion,
          service.model,
        );
      }
      const digest = reviewEvidenceSha256(evidence);
      await service.inbox.enqueue({
        deliveryId: `review-evidence-${digest}`,
        event: 'trusted_review_evidence',
        repositoryId: evidence.binding.repositoryId,
        installationId: Number(env.GITHUB_INSTALLATION_ID),
        receivedAt: (input.now?.() ?? new Date()).toISOString(),
        payload: evidence as unknown as Record<string, unknown>,
      });
      return c.json({ evidenceSha256: digest }, 201);
    } catch {
      return c.json({ error: 'review_evidence_unavailable' }, 503);
    }
  });
  app.get('/review/evidence/:digest', async (c) => {
    if (!/^[a-f0-9]{64}$/.test(c.req.param('digest')))
      return c.json({ error: 'invalid_evidence_digest' }, 400);
    try {
      const evidence = await input.reviewEvidence?.inbox.findReviewEvidence(c.req.param('digest'));
      if (
        evidence &&
        (reviewEvidenceSha256(evidence) !== c.req.param('digest') ||
          !validPrivateReviewOutcome(evidence.decision))
      )
        return c.json({ error: 'invalid_stored_review_evidence' }, 503);
      return evidence ? c.json(evidence) : c.json({ error: 'review_evidence_not_found' }, 404);
    } catch {
      return c.json({ error: 'review_evidence_unavailable' }, 503);
    }
  });
  app.post('/github/webhook', bodyLimit({ maxSize: MAX_WEBHOOK_BYTES }), async (c) => {
    const secret = env.GITHUB_WEBHOOK_SECRET?.trim() ?? '';
    if (secret.length < 32) return c.json({ error: 'controller_misconfigured' }, 503);
    const rawBody = await c.req.text();
    const verified = verifyGitHubWebhook({
      secret,
      rawBody,
      signature: c.req.header('x-hub-signature-256'),
      deliveryId: c.req.header('x-github-delivery'),
      event: c.req.header('x-github-event'),
      ...(input.now ? { now: input.now() } : {}),
    });
    if (!verified.ok) return c.json({ error: 'invalid_webhook', reason: verified.reason }, 401);
    const allowedAppId = Number(env.GITHUB_APP_ID);
    if (verified.ping) {
      if (!Number.isSafeInteger(allowedAppId) || verified.ping.appId !== allowedAppId)
        return c.json({ error: 'app_not_allowed' }, 403);
      return c.json({ accepted: true }, 200);
    }
    const allowedRepositoryId = Number(env.GITHUB_REPOSITORY_ID);
    const allowedInstallationId = Number(env.GITHUB_INSTALLATION_ID);
    const scoped = verified.ignored ?? verified.webhook;
    if (
      !Number.isSafeInteger(allowedRepositoryId) ||
      allowedRepositoryId <= 0 ||
      !Number.isSafeInteger(allowedInstallationId) ||
      allowedInstallationId <= 0 ||
      scoped.installationId !== allowedInstallationId ||
      (scoped.repositoryId !== undefined && scoped.repositoryId !== allowedRepositoryId) ||
      (verified.ignored?.appId !== undefined && verified.ignored.appId !== allowedAppId)
    )
      return c.json({ error: 'repository_not_allowed' }, 403);
    if (verified.ignored) return c.json({ accepted: true, ignored: true }, 200);
    try {
      const queued = await input.inbox.enqueue(verified.webhook);
      return c.json({ accepted: true, duplicate: !queued.inserted }, 202);
    } catch {
      // Do not acknowledge before durable insertion: GitHub retries 5xx deliveries.
      return c.json({ error: 'inbox_unavailable' }, 503);
    }
  });
  return app;
}
