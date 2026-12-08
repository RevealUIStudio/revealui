#!/usr/bin/env node
/**
 * Publish a trusted gate result as a check run on an exact pull request head,
 * from a workflow_run job. Uses the job GITHUB_TOKEN, so the check run belongs
 * to the GitHub Actions integration that the rulesets name.
 *
 *   open  --name <check name> --sha <head sha>
 *         Creates an in_progress check run and writes check_id=<id> to
 *         $GITHUB_OUTPUT.
 *   close --name <check name> --sha <head sha> --outcome <step outcome>
 *         [--id <check id>] [--summary-file <path>] [--opened <job result>]
 *         Completes the check run. The conclusion is success only when the
 *         outcome is exactly "success"; anything else (failure, skipped,
 *         cancelled, empty) is failure. Without an id it creates a completed
 *         failure check run so a missing open never leaves an older success
 *         standing as the latest result.
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL.
 *         With --opened (gate publisher App leg), the conclusion is success
 *         only when the opener job result is also exactly "success".
 *
 * Optional EXPECT_APP_ID: when set (gate publisher App leg), every check run
 * the API returns must belong to that App id and to the exact --sha, or the
 * script fails. Unset, the behavior is unchanged (GitHub Actions publish).
 * With EXPECT_APP_ID set, a close by --id first reads the check run and
 * refuses, before any write, unless it is the App's own open "Security review
 * gate" check run on the exact --sha.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ALLOWED_NAMES = new Set([
  'Security review gate',
  'Trusted gate judge',
  'Client / prospect name leak scan',
]);
const SUMMARY_MAX = 60000;
const APP_GATE_NAME = 'Security review gate';

/**
 * @param {string} outcome
 * @returns {'success' | 'failure'}
 */
export function conclusionFor(outcome) {
  return outcome === 'success' ? 'success' : 'failure';
}

/**
 * App leg close: success only when both the opener job and the gate job
 * succeeded. Without --opened the GitHub Actions mapping is unchanged.
 * @param {string} outcome
 * @param {string | undefined} opened
 * @returns {'success' | 'failure'}
 */
export function closeConclusion(outcome, opened) {
  if (opened !== undefined && opened !== 'success') return 'failure';
  return conclusionFor(outcome);
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  /** @type {Record<string, string>} */
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    if (!key || !key.startsWith('--')) throw new Error(`unexpected argument ${key ?? ''}`);
    flags[key.slice(2)] = rest[i + 1] ?? '';
  }
  if (mode !== 'open' && mode !== 'close') throw new Error('mode must be open or close');
  if (!ALLOWED_NAMES.has(flags.name ?? '')) throw new Error('check name is not an allowed gate name');
  if (!SHA_RE.test(flags.sha ?? '')) throw new Error('sha must be a full head sha');
  if (flags.id !== undefined && flags.id !== '' && !/^[0-9]+$/.test(flags.id)) {
    throw new Error('check id must be numeric');
  }
  return { mode, ...flags };
}

/**
 * @param {string} file
 */
export function readSummary(file) {
  if (!file || !existsSync(file)) return '';
  const text = readFileSync(file, 'utf8');
  return text.length > SUMMARY_MAX ? text.slice(text.length - SUMMARY_MAX) : text;
}

/**
 * True when no App is expected, or when the check run belongs to exactly the
 * expected App id.
 * @param {any} checkRun
 * @param {string} expected
 */
export function appMatches(checkRun, expected) {
  if (!expected) return true;
  if (!/^[0-9]+$/.test(expected)) return false;
  const id = checkRun?.app?.id;
  return typeof id === 'number' && String(id) === expected;
}

/**
 * When an App is expected, the returned check run must belong to it and to
 * the exact head, so a close by id can never complete another App's or
 * another head's check run.
 * @param {any} checkRun
 * @param {string} expected
 * @param {string} sha
 */
export function assertBound(checkRun, expected, sha) {
  if (!appMatches(checkRun, expected)) throw new Error('check run belongs to an unexpected app');
  if (expected && checkRun?.head_sha !== sha) throw new Error('check run is not on the expected head');
}

/**
 * App leg close by id: before any PATCH, the existing check run must be the
 * one this App opened for the gate on the exact head, and still open. A
 * mismatch throws, so nothing is written to another App's, another head's,
 * another check's, or an already completed check run.
 * @param {any} checkRun
 * @param {string} expected
 * @param {string} sha
 * @param {string} id
 */
export function assertCloseTarget(checkRun, expected, sha, id) {
  if (!expected) throw new Error('close target check needs an expected app id');
  if (!appMatches(checkRun, expected)) throw new Error('check run belongs to an unexpected app');
  if (checkRun?.head_sha !== sha) throw new Error('check run is not on the expected head');
  if (typeof checkRun?.id !== 'number' || String(checkRun.id) !== id) {
    throw new Error('check run id does not match --id');
  }
  if (checkRun?.name !== APP_GATE_NAME) throw new Error('check run is not the Security review gate');
  if (typeof checkRun?.status !== 'string' || checkRun.status === 'completed') {
    throw new Error('check run is already completed or has no status');
  }
}

/**
 * @param {string} method
 * @param {string} url
 * @param {string} token
 * @param {unknown} [body]
 */
async function send(method, url, token, body) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'revealui-gate-publisher',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  /** @type {{ method: string, redirect: 'error', headers: Record<string, string>, body?: string }} */
  const init = { method, redirect: 'error', headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`github api returned ${response.status}`);
  return response.json();
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @returns {Promise<{ mode: string, id: number, conclusion?: 'success' | 'failure' }>}
 */
export async function run(argv, env = process.env) {
  const args = parseArgs(argv);
  const expected = env.EXPECT_APP_ID ?? '';
  const token = env.GH_TOKEN ?? '';
  const repo = env.GITHUB_REPOSITORY ?? '';
  const runId = env.GITHUB_RUN_ID ?? '';
  const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
  if (!token || !REPO_RE.test(repo) || !/^[0-9]+$/.test(runId)) {
    throw new Error('missing GH_TOKEN, GITHUB_REPOSITORY or GITHUB_RUN_ID');
  }
  const api = `https://api.github.com/repos/${repo}/check-runs`;
  const detailsUrl = `${server}/${repo}/actions/runs/${runId}`;
  if (args.mode === 'open') {
    const created = await send('POST', api, token, {
      name: args.name,
      head_sha: args.sha,
      status: 'in_progress',
      external_id: runId,
      details_url: detailsUrl,
    });
    assertBound(created, expected, args.sha);
    const id = created && typeof created.id === 'number' ? created.id : 0;
    if (!id) throw new Error('check run was not created');
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `check_id=${id}\n`);
    process.stdout.write(`opened ${args.name} on ${args.sha}\n`);
    return { mode: 'open', id };
  }
  const conclusion = closeConclusion(args.outcome ?? '', args.opened);
  const summary = readSummary(args['summary-file'] ?? '') || `Gate step outcome: ${args.outcome || 'none'}.`;
  const output = { title: `${args.name}: ${conclusion}`, summary: `\`\`\`\n${summary}\n\`\`\`` };
  const body = { status: 'completed', conclusion, output, details_url: detailsUrl, external_id: runId };
  if (args.id && expected) {
    if (args.name !== APP_GATE_NAME) throw new Error('App close by id is only for the Security review gate');
    assertCloseTarget(await send('GET', `${api}/${args.id}`, token), expected, args.sha, args.id);
  }
  const closed = args.id
    ? await send('PATCH', `${api}/${args.id}`, token, body)
    : await send('POST', api, token, { name: args.name, head_sha: args.sha, ...body });
  assertBound(closed, expected, args.sha);
  process.stdout.write(`closed ${args.name} on ${args.sha}: ${conclusion}\n`);
  return { mode: 'close', id: closed && typeof closed.id === 'number' ? closed.id : 0, conclusion };
}

async function main() {
  const result = await run(process.argv.slice(2));
  if (result.conclusion && result.conclusion !== 'success') process.exitCode = 1;
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  main().catch((error) => {
    process.stderr.write(`gate publisher: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
