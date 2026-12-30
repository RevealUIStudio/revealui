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
 *         [--resolve-outcome <step outcome>] [--base <ref>] [--skip-bases <refs>]
 *         Completes the check run. The conclusion is success only when the
 *         outcome is exactly "success"; anything else (failure, skipped,
 *         cancelled, empty) is failure. With --resolve-outcome, anything but
 *         an exact "success" for the resolve step is failure, whatever the
 *         gate outcome. Only after a successful resolve, a --base listed in
 *         --skip-bases (space separated) closes as skipped, for a gate that is
 *         not evaluated on that base. Without an id it creates a completed
 *         check run so a missing open never leaves an older success standing
 *         as the latest result. With --opened (gate publisher App leg), the
 *         conclusion is success only when the opener job result is also
 *         exactly "success"; this is checked first, so a failed opener is
 *         failure even on a skip base.
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL.
 *
 * Optional EXPECT_APP_ID: when set (gate publisher App), every check run
 * the API returns must belong to that App id and to the exact --sha, or the
 * script fails. Unset, the behavior is unchanged (GitHub Actions publish).
 * With EXPECT_APP_ID set, a close by --id first reads the check run and
 * refuses, before any write, unless it is the App's own open check run with
 * the requested name on the exact --sha. App close by id is allowed only for
 * "Security review gate" and "Client / prospect name leak scan".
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
const LEAK_SCAN_NAME = 'Client / prospect name leak scan';
/** Check names an App close by id may complete. */
const APP_CLOSE_NAMES = new Set([APP_GATE_NAME, LEAK_SCAN_NAME]);

/**
 * @param {string} outcome
 * @returns {'success' | 'failure'}
 */
export function conclusionFor(outcome) {
  return outcome === 'success' ? 'success' : 'failure';
}

/**
 * Close conclusion for a gate check. With opened (gate publisher App leg),
 * anything but an exact "success" for the opener job is failure, whatever
 * else succeeded. With resolveOutcome (check opened before the pull request
 * was resolved), a resolve failure is always failure, so an older success on
 * the same head never stays the latest result; only after a successful resolve
 * does a base listed in skipBases close as skipped. Without either flag the
 * GitHub Actions mapping is unchanged.
 * @param {{ outcome?: string, opened?: string, resolveOutcome?: string, base?: string, skipBases?: string }} input
 * @returns {'success' | 'failure' | 'skipped'}
 */
export function closeConclusion({ outcome = '', opened, resolveOutcome, base = '', skipBases = '' }) {
  if (opened !== undefined && opened !== 'success') return 'failure';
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
  if (flags.publish !== undefined) {
    throw new Error('--publish is not supported');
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
 * @param {string} [name] requested check name; defaults to the Security review gate
 */
export function assertCloseTarget(checkRun, expected, sha, id, name = APP_GATE_NAME) {
  if (!expected) throw new Error('close target check needs an expected app id');
  if (!appMatches(checkRun, expected)) throw new Error('check run belongs to an unexpected app');
  if (checkRun?.head_sha !== sha) throw new Error('check run is not on the expected head');
  if (typeof checkRun?.id !== 'number' || String(checkRun.id) !== id) {
    throw new Error('check run id does not match --id');
  }
  if (!APP_CLOSE_NAMES.has(name)) throw new Error('check name is not an App close by id name');
  if (checkRun?.name !== name) throw new Error(`check run is not the ${name}`);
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
  const conclusion = closeConclusion({
    outcome: args.outcome ?? '',
    opened: args.opened,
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
  if (args.id && expected) {
    if (!APP_CLOSE_NAMES.has(args.name)) {
      throw new Error(
        'App close by id is only for the Security review gate or the Client / prospect name leak scan',
      );
    }
    assertCloseTarget(
      await send('GET', `${api}/${args.id}`, token),
      expected,
      args.sha,
      args.id,
      args.name,
    );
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
  if (result.conclusion === 'failure') process.exitCode = 1;
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  main().catch((error) => {
    process.stderr.write(`gate publisher: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
