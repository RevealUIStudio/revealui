import { GitHubAppClient, GitHubAppError } from './github-app.js';
import { isModelProviderStopCode } from './model-errors.js';
import { isReviewSizeLimitCode } from './review-limits.js';
import {
  isReviewProviderId,
  isValidReviewModel,
  OPENROUTER_PINNED_MODEL,
  REVIEW_PROVIDER_IDS,
  type ReviewProviderId,
  reviewModelBindingId,
  reviewProviderSpec,
} from './review-provider.js';
import { requestStructuredReview, TrustedReviewerWebhookHandler } from './trusted-reviewer.js';

export function isScheduledReviewSweep(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.REVIEW_PULL_REQUEST_NUMBER?.trim() ?? '') === '';
}

export function reviewSweepExitCode(failures: number): number {
  if (!Number.isSafeInteger(failures) || failures < 0) return 1;
  return failures > 0 ? 1 : 0;
}

export async function runTrustedReviewSweep(input: {
  pullRequests: readonly number[];
  scheduled: boolean;
  reviewPullRequest: (number: number) => Promise<void>;
  write?: (line: string) => void;
}): Promise<number> {
  const write = input.write ?? ((line: string) => process.stderr.write(line));
  let failures = 0;
  for (const [index, number] of input.pullRequests.entries()) {
    try {
      await input.reviewPullRequest(number);
    } catch (error) {
      const code = error instanceof GitHubAppError ? error.code : 'reviewer_error';
      if (input.scheduled && isReviewSizeLimitCode(code)) {
        write(
          `trusted-reviewer PR #${number} is too large for automated review and needs a human: ${code}\n`,
        );
        continue;
      }
      failures += 1;
      write(`trusted-reviewer PR #${number} failed: ${code}\n`);
      if (isModelProviderStopCode(code)) {
        // The provider refused this run. Every later PR would be refused the
        // same way and spend more of the limit, so stop and leave them for the
        // next run. Deferred PRs are not reviewed, so the run still fails.
        const deferred = input.pullRequests.length - index - 1;
        write(
          `trusted-reviewer stopped: model provider refused (${code}); ${deferred} pull requests deferred to the next run\n`,
        );
        break;
      }
    }
  }
  return failures;
}

export interface ReviewerModelConfig {
  provider: ReviewProviderId;
  apiKey: string;
  /** Provider model slug sent in the request. */
  model: string;
  /** Model identifier written into the review binding and receipt. */
  boundModel: string;
  policyVersion: string;
}

/**
 * Read the model provider settings. Every value is required and checked here,
 * so a missing or unknown provider, a missing key for the chosen provider, or
 * a malformed model stops the run before any network call.
 */
export function readReviewerModelConfig(
  env: Readonly<Record<string, string | undefined>>,
): ReviewerModelConfig {
  const read = (name: string): string => {
    const value = env[name]?.trim() ?? '';
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const providerText = read('REVIEW_PROVIDER');
  if (!isReviewProviderId(providerText))
    throw new Error(`REVIEW_PROVIDER must be one of: ${REVIEW_PROVIDER_IDS.join(', ')}`);
  const spec = reviewProviderSpec(providerText);
  const apiKey = read(spec.apiKeyEnv);
  const model = read('REVIEW_MODEL');
  if (spec.id === 'openrouter' && model !== OPENROUTER_PINNED_MODEL)
    throw new Error(`REVIEW_MODEL must be the pinned openrouter model ${OPENROUTER_PINNED_MODEL}`);
  if (!isValidReviewModel(spec.id, model))
    throw new Error(`REVIEW_MODEL is not a valid ${spec.id} model name`);
  const policyVersion = read('REVIEW_POLICY_VERSION');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(policyVersion))
    throw new Error('invalid REVIEW_POLICY_VERSION');
  return {
    provider: spec.id,
    apiKey,
    model,
    boundModel: reviewModelBindingId(spec.id, model),
    policyVersion,
  };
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
  const repositoryId = positiveInteger('GITHUB_REPOSITORY_ID');
  const reviewer = {
    id: positiveInteger('GITHUB_REVIEWER_BOT_ID'),
    login: required('GITHUB_REVIEWER_BOT_LOGIN'),
  };
  if (!/^[A-Za-z0-9-]+\[bot\]$/.test(reviewer.login))
    throw new Error('GITHUB_REVIEWER_BOT_LOGIN must name a GitHub App bot');
  const { provider, apiKey, model, boundModel, policyVersion } = readReviewerModelConfig(
    process.env,
  );
  const github = new GitHubAppClient({
    appId: positiveInteger('GITHUB_APP_ID'),
    installationId: positiveInteger('GITHUB_INSTALLATION_ID'),
    repositoryId,
    repositoryFullName: required('GITHUB_REPOSITORY_FULL_NAME'),
    privateKey: required('GITHUB_APP_PRIVATE_KEY'),
    role: 'reviewer',
  });
  const handler = new TrustedReviewerWebhookHandler(
    github,
    { repositoryId, reviewer, policyVersion, model: boundModel },
    (snapshot) => requestStructuredReview({ snapshot, provider, apiKey, model, policyVersion }),
  );
  const scheduled = isScheduledReviewSweep(process.env);
  const pullRequests = scheduled
    ? await github.listOpenPullRequestNumbers('test')
    : [positiveInteger('REVIEW_PULL_REQUEST_NUMBER')];
  const failures = await runTrustedReviewSweep({
    pullRequests,
    scheduled,
    reviewPullRequest: (number) => handler.reviewPullRequest(number),
  });
  if (reviewSweepExitCode(failures) !== 0) {
    throw new Error(`${failures} pull request reviews incomplete`);
  }
}

function invokedAsCli(): boolean {
  const entry = process.argv[1] ?? '';
  return entry.endsWith('trusted-reviewer-run.ts') || entry.endsWith('trusted-reviewer-run.js');
}

if (invokedAsCli()) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `trusted-reviewer failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
    process.exitCode = 1;
  });
}
