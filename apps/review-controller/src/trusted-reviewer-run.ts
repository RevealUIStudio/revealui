import { fileURLToPath } from 'node:url';
import { parseReviewHeadRepositories } from '@revealui/security/review-receipt';
import { GitHubAppClient, GitHubAppError } from './github-app.js';
import { ReviewEvidenceClient } from './review-evidence-client.js';
import { requestStructuredReview, TrustedReviewerWebhookHandler } from './trusted-reviewer.js';

export const REVIEW_MAX_PULL_REQUESTS = 64;

/** Each selected PR gets its own bounded job; never silently truncate a scheduled batch. */
export async function reviewPullRequestPlan(
  github: Pick<GitHubAppClient, 'getPullRequest' | 'listOpenPullRequestNumbers'>,
  onePullRequest?: number,
): Promise<number[]> {
  let numbers: number[];
  if (onePullRequest !== undefined) {
    if (!Number.isSafeInteger(onePullRequest) || onePullRequest <= 0)
      throw new GitHubAppError('invalid_review_pull_request_plan');
    const pr = await github.getPullRequest(onePullRequest);
    if (typeof pr.draft !== 'boolean' || !['open', 'closed'].includes(String(pr.state)))
      throw new GitHubAppError('invalid_review_pull_request_plan');
    numbers = pr.state === 'open' && !pr.draft ? [onePullRequest] : [];
  } else {
    numbers = await github.listOpenPullRequestNumbers('test', { readyOnly: true });
  }
  if (
    !Array.isArray(numbers) ||
    numbers.length > REVIEW_MAX_PULL_REQUESTS ||
    new Set(numbers).size !== numbers.length ||
    numbers.some((number) => !Number.isSafeInteger(number) || number <= 0)
  )
    throw new GitHubAppError('invalid_review_pull_request_plan');
  return numbers.sort((left, right) => left - right);
}

function required(name: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function positiveInteger(name: string): number {
  const value = required(name);
  const parsed = Number(value);
  if (!(/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(parsed)))
    throw new Error(`${name} must be a positive integer`);
  return parsed;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const list = args.length === 1 && args[0] === '--list';
  if (args.length > 0 && !list) throw new Error('invalid reviewer command');
  const repositoryId = positiveInteger('GITHUB_REPOSITORY_ID');
  const allowedHeadRepositories = parseReviewHeadRepositories(
    process.env.REVEALFLEET_REVIEW_ALLOWED_HEAD_REPOSITORIES,
  );
  const github = new GitHubAppClient({
    allowedHeadRepositories,
    appId: positiveInteger('GITHUB_APP_ID'),
    installationId: positiveInteger('GITHUB_INSTALLATION_ID'),
    repositoryId,
    repositoryFullName: required('GITHUB_REPOSITORY_FULL_NAME'),
    privateKey: required('GITHUB_APP_PRIVATE_KEY'),
    role: 'reviewer',
  });
  if (list) {
    const one = process.env.REVIEW_PULL_REQUEST_NUMBER?.trim()
      ? positiveInteger('REVIEW_PULL_REQUEST_NUMBER')
      : undefined;
    const numbers = await reviewPullRequestPlan(github, one);
    process.stdout.write(`pull_requests=${JSON.stringify(numbers)}\n`);
    return;
  }
  const number = positiveInteger('REVIEW_PULL_REQUEST_NUMBER');
  const reviewer = {
    id: positiveInteger('GITHUB_REVIEWER_BOT_ID'),
    login: required('GITHUB_REVIEWER_BOT_LOGIN'),
  };
  if (!/^[A-Za-z0-9-]+\[bot\]$/.test(reviewer.login))
    throw new Error('GITHUB_REVIEWER_BOT_LOGIN must name a GitHub App bot');
  const apiKey = required('OPENAI_API_KEY');
  const projectId = required('OPENAI_PROJECT_ID');
  const model = required('OPENAI_REVIEW_MODEL');
  const policyVersion = required('OPENAI_REVIEW_POLICY_VERSION');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(policyVersion))
    throw new Error('invalid OPENAI_REVIEW_POLICY_VERSION');
  const evidence = new ReviewEvidenceClient(
    required('REVIEW_CONTROLLER_URL'),
    github,
    policyVersion,
    model,
  );
  const handler = new TrustedReviewerWebhookHandler(
    github,
    { repositoryId, reviewer, policyVersion, model },
    (snapshot) => requestStructuredReview({ snapshot, apiKey, projectId, model, policyVersion }),
    (snapshot, decision) => evidence.persist(snapshot, decision),
    (digest, snapshot) => evidence.verify(digest, snapshot),
  );
  await handler.reviewPullRequest(number);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `trusted-reviewer failed: ${error instanceof GitHubAppError ? error.code : 'reviewer_error'}\n`,
    );
    process.exitCode = 1;
  });
}
