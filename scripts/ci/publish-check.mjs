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
 *         [--id <check id>] [--summary-file <path>]
 *         [--resolve-outcome <step outcome>] [--base <ref>] [--skip-bases <refs>]
 *         Completes the check run. The conclusion is success only when the
 *         outcome is exactly "success"; anything else (failure, skipped,
 *         cancelled, empty) is failure. With --resolve-outcome, anything but
 *         an exact "success" for the resolve step is failure, whatever the
 *         gate outcome. Only after a successful resolve, a --base listed in
 *         --skip-bases (space separated) closes as skipped, for a gate that is
 *         not evaluated on that base. Without an id it creates a completed
 *         check run so a missing open never leaves an older success standing
 *         as the latest result.
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ALLOWED_NAMES = new Set(['Security review gate', 'Trusted gate judge']);
const SUMMARY_MAX = 60000;

/**
 * @param {string} outcome
 * @returns {'success' | 'failure'}
 */
export function conclusionFor(outcome) {
  return outcome === 'success' ? 'success' : 'failure';
}

/**
 * Close conclusion for a gate whose check was opened before the pull request
 * was resolved. A resolve failure is always failure, so an older success on
 * the same head never stays the latest result.
 * @param {{ outcome?: string, resolveOutcome?: string, base?: string, skipBases?: string }} input
 * @returns {'success' | 'failure' | 'skipped'}
 */
export function closeConclusion({ outcome = '', resolveOutcome, base = '', skipBases = '' }) {
  if (resolveOutcome !== undefined) {
    if (resolveOutcome !== 'success') return 'failure';
    const skip = skipBases.split(/\s+/).filter(Boolean);
    if (base && skip.includes(base)) return 'skipped';
  }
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
 * @param {string} method
 * @param {string} url
 * @param {string} token
 * @param {unknown} body
 */
async function send(method, url, token, body) {
  const response = await fetch(url, {
    method,
    redirect: 'error',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'revealui-gate-publisher',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`github api returned ${response.status}`);
  return response.json();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.GH_TOKEN ?? '';
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const runId = process.env.GITHUB_RUN_ID ?? '';
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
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
    const id = created && typeof created.id === 'number' ? created.id : 0;
    if (!id) throw new Error('check run was not created');
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `check_id=${id}\n`);
    process.stdout.write(`opened ${args.name} on ${args.sha}\n`);
    return;
  }
  const conclusion = closeConclusion({
    outcome: args.outcome ?? '',
    resolveOutcome: args['resolve-outcome'],
    base: args.base ?? '',
    skipBases: args['skip-bases'] ?? '',
  });
  const fallback =
    conclusion === 'skipped'
      ? `Not evaluated for base ${args.base}.`
      : `Gate step outcome: ${args.outcome || 'none'}; resolve outcome: ${args['resolve-outcome'] ?? 'n/a'}.`;
  const summary = readSummary(args['summary-file'] ?? '') || fallback;
  const output = { title: `${args.name}: ${conclusion}`, summary: `\`\`\`\n${summary}\n\`\`\`` };
  const body = { status: 'completed', conclusion, output, details_url: detailsUrl, external_id: runId };
  if (args.id) {
    await send('PATCH', `${api}/${args.id}`, token, body);
  } else {
    await send('POST', api, token, { name: args.name, head_sha: args.sha, ...body });
  }
  process.stdout.write(`closed ${args.name} on ${args.sha}: ${conclusion}\n`);
  if (conclusion === 'failure') process.exitCode = 1;
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  main().catch((error) => {
    process.stderr.write(`gate publisher: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
