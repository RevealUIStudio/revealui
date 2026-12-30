/**
 * Proof of green for the test to main promotion skip (audit R1).
 *
 * The changes job in ci.yml skips the expensive suite on a same-repo test to
 * main promotion. That skip is sound only when the exact PR head SHA already
 * passed the suite on its push run on refs/heads/test. This script proves it
 * from the GitHub API alone and prints one line:
 *
 *   proven
 *   unproven: <reason>
 *
 * Anything other than the exact line "proven" means the changes job keeps the
 * full suite. Every API error, odd response, missing run, failed, cancelled or
 * skipped check, other SHA, other branch, other app, other event or fork is
 * "unproven" (fail closed). Zero dependencies; Node 24 global fetch.
 *
 * Required on that SHA, from app 15368 (GitHub Actions), in the newest push
 * run on refs/heads/test of each workflow:
 *   - ci.yml: the run concluded success; every required result check named in
 *     required-check-result.mjs (except Docker images) is success; and every
 *     suite job a push to test schedules ("<label> (suite)") is success, so a
 *     run that skipped its suites (for example sha-covered-by-pr) proves nothing.
 *   - docker.yml: the run concluded success and "Docker images" is success.
 * Integration Tests and Coverage never run on a push to test, so ci.yml still
 * runs them on a proven promotion PR (promotion_proven output).
 *
 * Trust root: the push run on refs/heads/test executes the ci.yml and
 * docker.yml of the test commit itself, which is the exact PR head SHA. So
 * this proof trusts test's own workflow files, which only reach test through
 * a reviewed PR into test. The proof script and its check list run from the
 * main (base) checkout, never from the PR.
 *
 * Scope parity: on a push to test the six suite jobs above run the same jobs,
 * the same Playwright project (chromium) and the same spec files as on a pull
 * request, and typecheck and build run on all packages instead of only the
 * affected ones, so a push run is never narrower than the PR suite.
 *
 * Re-runs: a re-run keeps the run id and raises run_attempt. The run's
 * status and conclusion describe its newest attempt, and filter=latest
 * returns the newest check run for each name in the suite, so an older
 * success never outweighs a newer failed attempt, and every check run listed
 * under a required name must be success.
 *
 * Env: GH_TOKEN, REPO (owner/name), REPO_ID, HEAD_SHA, HEAD_REPO_ID,
 * GITHUB_API_URL (optional, default https://api.github.com).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LABELS } from './required-check-result.mjs';

export const ACTIONS_APP_ID = 15368;
export const PUSH_BRANCH = 'test';

/** Labels of required result checks whose suite job runs on a push to test. */
const PUSH_SUITE_IDS = [
  'unit',
  'build',
  'migrations',
  'e2e-smoke',
  'e2e-accessibility',
  'e2e-visual',
];

/**
 * @typedef {Object} WorkflowRequirement
 * @property {string} workflow file name under .github/workflows
 * @property {string[]} checks check run names that must be success
 */

/** @returns {WorkflowRequirement[]} */
export function requiredEvidence() {
  const ciChecks = [];
  for (const [id, label] of Object.entries(LABELS)) {
    if (id === 'docker') continue;
    ciChecks.push(label);
  }
  for (const id of PUSH_SUITE_IDS) {
    ciChecks.push(`${LABELS[id]} (suite)`);
  }
  return [
    { workflow: 'ci.yml', checks: ciChecks },
    { workflow: 'docker.yml', checks: [LABELS.docker] },
  ];
}

const HEX = '0123456789abcdef';

/** @param {string} value */
export function isFullSha(value) {
  if (typeof value !== 'string' || value.length !== 40) return false;
  for (const ch of value) {
    if (!HEX.includes(ch)) return false;
  }
  return true;
}

/** @param {string} value */
export function isRepoSlug(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  return parts.length === 2 && parts[0].length > 0 && parts[1].length > 0;
}

/** @param {string} value */
function isPositiveIntString(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 20) return false;
  for (const ch of value) {
    if (ch < '0' || ch > '9') return false;
  }
  return value !== '0' && !value.startsWith('0');
}

class ProofError extends Error {}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} apiUrl
 * @param {string} token
 * @param {string} route path and query, starting with /
 */
async function getJson(fetchImpl, apiUrl, token, route) {
  let res;
  try {
    res = await fetchImpl(`${apiUrl}${route}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    });
  } catch (err) {
    throw new ProofError(`API request failed for ${route}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res || res.status !== 200) {
    throw new ProofError(`API status ${res ? res.status : 'none'} for ${route}`);
  }
  try {
    return await res.json();
  } catch {
    throw new ProofError(`API body is not JSON for ${route}`);
  }
}

/**
 * @typedef {Object} ProofInput
 * @property {string} repo
 * @property {string} repoId
 * @property {string} headSha
 * @property {string} headRepoId
 * @property {string} token
 * @property {string} [apiUrl]
 * @property {typeof fetch} [fetchImpl]
 */

/**
 * @typedef {Object} ProofResult
 * @property {boolean} proven
 * @property {string} reason
 */

/**
 * @param {ProofInput} input
 * @returns {Promise<ProofResult>}
 */
export async function provePromotion(input) {
  try {
    return await provePromotionOrThrow(input);
  } catch (err) {
    if (err instanceof ProofError) return { proven: false, reason: err.message };
    return {
      proven: false,
      reason: `unexpected error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** @param {ProofInput} input */
async function provePromotionOrThrow(input) {
  const apiUrl = input.apiUrl && input.apiUrl.length > 0 ? input.apiUrl : 'https://api.github.com';
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ProofError('no fetch available');
  if (!input.token) throw new ProofError('no API token');
  if (!isRepoSlug(input.repo)) throw new ProofError('REPO is not owner/name');
  if (!isPositiveIntString(input.repoId)) throw new ProofError('REPO_ID is not a repository id');
  if (!isFullSha(input.headSha)) throw new ProofError('HEAD_SHA is not a full lowercase SHA');
  if (input.headRepoId !== input.repoId) {
    throw new ProofError('PR head repository is not this repository (fork or missing)');
  }

  for (const requirement of requiredEvidence()) {
    await proveWorkflow(fetchImpl, apiUrl, input, requirement);
  }
  return { proven: true, reason: 'proven' };
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} apiUrl
 * @param {ProofInput} input
 * @param {WorkflowRequirement} requirement
 */
async function proveWorkflow(fetchImpl, apiUrl, input, requirement) {
  const { workflow, checks } = requirement;
  const query = new URLSearchParams({
    event: 'push',
    branch: PUSH_BRANCH,
    head_sha: input.headSha,
    per_page: '100',
  });
  const runsBody = await getJson(
    fetchImpl,
    apiUrl,
    input.token,
    `/repos/${input.repo}/actions/workflows/${workflow}/runs?${query.toString()}`,
  );
  const runs = runsBody && Array.isArray(runsBody.workflow_runs) ? runsBody.workflow_runs : null;
  if (!runs) throw new ProofError(`${workflow}: runs response has no workflow_runs`);

  const repoId = Number(input.repoId);
  const matching = runs.filter(
    (run) =>
      run &&
      run.event === 'push' &&
      run.head_branch === PUSH_BRANCH &&
      run.head_sha === input.headSha &&
      run.path === `.github/workflows/${workflow}` &&
      run.head_repository &&
      run.head_repository.id === repoId &&
      run.repository &&
      run.repository.id === repoId,
  );
  if (matching.length === 0) {
    throw new ProofError(`${workflow}: no push run on refs/heads/${PUSH_BRANCH} for ${input.headSha}`);
  }
  matching.sort((a, b) => Number(b.id) - Number(a.id));
  const run = matching[0];
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    throw new ProofError(
      `${workflow}: newest push run ${run.id} (attempt ${run.run_attempt ?? 'unknown'}) is ${run.status}/${run.conclusion ?? 'none'}`,
    );
  }
  if (!Number.isSafeInteger(run.check_suite_id) || run.check_suite_id <= 0) {
    throw new ProofError(`${workflow}: run ${run.id} has no check suite id`);
  }

  const checkRuns = await listSuiteCheckRuns(fetchImpl, apiUrl, input, run.check_suite_id, workflow);
  for (const name of checks) {
    const named = checkRuns.filter((check) => check && check.name === name);
    if (named.length === 0) {
      throw new ProofError(`${workflow}: check "${name}" is missing from run ${run.id}`);
    }
    for (const check of named) {
      if (!check.app || check.app.id !== ACTIONS_APP_ID) {
        throw new ProofError(`${workflow}: check "${name}" is not from app ${ACTIONS_APP_ID}`);
      }
      if (check.head_sha !== input.headSha) {
        throw new ProofError(`${workflow}: check "${name}" is on another SHA`);
      }
      if (check.status !== 'completed' || check.conclusion !== 'success') {
        throw new ProofError(
          `${workflow}: check "${name}" is ${check.status}/${check.conclusion ?? 'none'}`,
        );
      }
    }
  }
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} apiUrl
 * @param {ProofInput} input
 * @param {number} suiteId
 * @param {string} workflow
 */
async function listSuiteCheckRuns(fetchImpl, apiUrl, input, suiteId, workflow) {
  const all = [];
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({ filter: 'latest', per_page: '100', page: String(page) });
    const body = await getJson(
      fetchImpl,
      apiUrl,
      input.token,
      `/repos/${input.repo}/check-suites/${suiteId}/check-runs?${query.toString()}`,
    );
    if (!body || !Array.isArray(body.check_runs) || !Number.isSafeInteger(body.total_count)) {
      throw new ProofError(`${workflow}: check runs response is malformed`);
    }
    all.push(...body.check_runs);
    if (all.length >= body.total_count || body.check_runs.length === 0) {
      if (all.length < body.total_count) {
        throw new ProofError(`${workflow}: check runs list ended early`);
      }
      return all;
    }
  }
  throw new ProofError(`${workflow}: too many check runs in suite ${suiteId}`);
}

/** @param {NodeJS.ProcessEnv} env */
export function inputFromEnv(env) {
  return {
    repo: env.REPO ?? '',
    repoId: env.REPO_ID ?? '',
    headSha: env.HEAD_SHA ?? '',
    headRepoId: env.HEAD_REPO_ID ?? '',
    token: env.GH_TOKEN ?? '',
    apiUrl: env.GITHUB_API_URL ?? '',
  };
}

/** @param {ProofResult} result */
export function formatResult(result) {
  if (result.proven) return 'proven';
  const oneLine = result.reason.split('\n').join(' ').split('\r').join(' ');
  return `unproven: ${oneLine}`;
}

async function main() {
  const result = await provePromotion(inputFromEnv(process.env));
  process.stdout.write(`${formatResult(result)}\n`);
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  await main();
}
