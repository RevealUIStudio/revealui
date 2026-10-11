import { serve } from '@hono/node-server';
import { createReviewControllerDatabase } from '@revealui/db/review-controller';
import { parseReviewHeadRepositories } from '@revealui/security/review-receipt';
import { createReviewControllerApp } from './app.js';
import { ShadowWebhookHandler } from './event-handler.js';
import { GitHubAppClient } from './github-app.js';
import { PostgresWebhookInbox } from './inbox.js';
import { PostgresShadowObservationStore } from './observations.js';
import { readReceiptPolicy } from './receipt-policy.js';
import { PostgresSignedReceiptStore } from './receipt-store.js';
import { fetchPullRequestSnapshot } from './snapshot.js';
import { runWebhookWorker } from './worker.js';

function required(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function boot(): Promise<void> {
  if (required('GITHUB_WEBHOOK_SECRET').length < 32)
    throw new Error('GITHUB_WEBHOOK_SECRET must contain at least 32 characters');
  const repositoryId = Number(required('GITHUB_REPOSITORY_ID'));
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0)
    throw new Error('GITHUB_REPOSITORY_ID must be a positive integer');
  const installationId = Number(required('GITHUB_INSTALLATION_ID'));
  if (!Number.isSafeInteger(installationId) || installationId <= 0)
    throw new Error('GITHUB_INSTALLATION_ID must be a positive integer');
  const appId = Number(required('GITHUB_APP_ID'));
  if (!Number.isSafeInteger(appId) || appId <= 0)
    throw new Error('GITHUB_APP_ID must be a positive integer');
  const repositoryFullName = required('GITHUB_REPOSITORY_FULL_NAME');
  const receiptPolicy = readReceiptPolicy(process.env);
  if (receiptPolicy && receiptPolicy.repositoryFullName !== repositoryFullName)
    throw new Error('receipt policy repository does not match controller repository');
  if (receiptPolicy?.trustedReviewer) {
    const reviewerAppId = Number(required('GITHUB_REVIEWER_APP_ID'));
    if (!Number.isSafeInteger(reviewerAppId) || reviewerAppId <= 0 || reviewerAppId === appId)
      throw new Error('reviewer App must be valid and independent of controller App');
  }
  const allowedHeadRepositories = parseReviewHeadRepositories(
    process.env.REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES,
  );
  const privateKey = required('GITHUB_APP_PRIVATE_KEY');
  const database = createReviewControllerDatabase(required('DATABASE_URL'));
  try {
    const inbox = new PostgresWebhookInbox(database.db);
    await inbox.ready();
    const port = Number(process.env.PORT ?? '8080');
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535)
      throw new Error('PORT must be a valid TCP port');
    const github = new GitHubAppClient({
      appId,
      installationId,
      repositoryId,
      repositoryFullName,
      privateKey,
      allowedHeadRepositories,
      receiptEvaluationEnabled: Boolean(receiptPolicy),
      codeqlEvidenceEnabled: process.env.REVIEW_RECEIPT_CODEQL_EVIDENCE_ENABLED === 'true',
    });
    const app = createReviewControllerApp({
      inbox,
      ...(receiptPolicy?.trustedReviewer
        ? {
            reviewEvidence: {
              inbox,
              getSnapshot: (number: number) => fetchPullRequestSnapshot(github, number),
              getPullRequestMetadata: (number: number) =>
                github.getPullRequest(number, { historicalReviewEvidence: true }),
              policyVersion: receiptPolicy.trustedReviewer.policyVersion,
              model: receiptPolicy.trustedReviewer.model,
            },
          }
        : {}),
    });
    const observations = new PostgresShadowObservationStore(database.db);
    const receipts = new PostgresSignedReceiptStore(database.db);
    await receipts.ready();
    if (receiptPolicy?.mode === 'publish') {
      const latestReceipts = await receipts.listLatest(repositoryId);
      for (const receipt of latestReceipts) {
        await inbox.scheduleReceiptExpiration({
          ...receipt,
          installationId,
        });
      }
    }
    const abortController = new AbortController();
    const server = serve({ fetch: app.fetch, port }, (info) => {
      process.stdout.write(`review-controller listening on :${info.port}\n`);
    });
    const stop = () => {
      abortController.abort();
      server.close();
    };
    const closed = new Promise<void>((resolve) => server.once('close', resolve));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const worker = runWebhookWorker({
      inbox,
      handler: new ShadowWebhookHandler(
        github,
        observations,
        receiptPolicy,
        receipts,
        inbox,
        inbox,
      ),
      signal: abortController.signal,
    });
    try {
      await Promise.all([closed, worker]);
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } finally {
    await database.close();
  }
}

boot().catch(() => {
  // Driver/parser exceptions may contain connection details or credential material.
  process.stderr.write('review-controller startup failed\n');
  process.exitCode = 1;
});
