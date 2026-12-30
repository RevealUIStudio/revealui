#!/usr/bin/env node
/**
 * Resolve the pull request behind a PR Event Relay run, for trusted
 * workflow_run jobs. Reads the GitHub API only. Never reads relay artifacts,
 * logs, or any file from the pull request.
 *
 * Fails closed: exits non-zero unless exactly one open pull request has
 * head.sha equal to the relay run head sha and a base branch in the allowed
 * set, and that pull request's head repository is the relay run head
 * repository. Candidates come from the relay run pull request numbers, the
 * head branch listing, and commits/{sha}/pulls, so a second open pull request
 * that shares the head sha is always seen and refused. Prints `number=<n>`,
 * `base=<ref>` and `head=<sha>` lines for $GITHUB_OUTPUT.
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, HEAD_SHA, HEAD_REPO (relay run
 * head_repository.full_name), HEAD_OWNER, HEAD_BRANCH, RELAY_PR_NUMBERS
 * (space separated numbers from workflow_run.pull_requests, may be empty for
 * fork pull requests), ALLOWED_BASES (default "test main").
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const ASSOCIATED_PAGE_SIZE = 100;
const ASSOCIATED_PAGE_LIMIT = 10;

/**
 * Pick the single pull request the relay run belongs to.
 * @param {unknown[]} candidates pull request objects from the REST API
 * @param {{ headSha: string, headRepo: string, allowedBases: string[] }} expect
 * @returns {{ ok: true, number: number, base: string, head: string } | { ok: false, reason: string }}
 */
export function selectPullRequest(candidates, expect) {
  if (!SHA_RE.test(expect.headSha)) return { ok: false, reason: 'relay head sha is not a full sha' };
  if (typeof expect.headRepo !== 'string' || !REPO_RE.test(expect.headRepo)) {
    return { ok: false, reason: 'relay head repository is missing or invalid' };
  }
  const seen = new Map();
  for (const pr of candidates) {
    if (!pr || typeof pr !== 'object') continue;
    const number = Number(pr.number);
    if (!Number.isSafeInteger(number) || number < 1) continue;
    if (pr.state !== 'open') continue;
    const head = pr.head && typeof pr.head.sha === 'string' ? pr.head.sha : '';
    const base = pr.base && typeof pr.base.ref === 'string' ? pr.base.ref : '';
    const headRepo =
      pr.head && pr.head.repo && typeof pr.head.repo.full_name === 'string' ? pr.head.repo.full_name : '';
    if (head !== expect.headSha) continue;
    if (!expect.allowedBases.includes(base)) continue;
    seen.set(number, { number, base, head, headRepo });
  }
  if (seen.size === 0) return { ok: false, reason: 'no open pull request matches the relay head' };
  // Counted before the head repository check, so a second open pull request
  // from any repository that shares this head always refuses.
  if (seen.size > 1) return { ok: false, reason: 'more than one open pull request matches the relay head' };
  const [only] = seen.values();
  if (only.headRepo !== expect.headRepo) {
    return { ok: false, reason: 'pull request head repository does not match the relay head repository' };
  }
  return { ok: true, number: only.number, base: only.base, head: only.head };
}

/**
 * @param {string} url
 * @param {string} token
 */
async function getJson(url, token) {
  const response = await fetch(url, {
    redirect: 'error',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'revealui-relay-resolver',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) throw new Error(`github api returned ${response.status}`);
  return response.json();
}

/**
 * Gather candidates from the API and pick the relay pull request.
 * @param {Record<string, string | undefined>} env
 * @param {(url: string, token: string) => Promise<unknown>} fetchJson
 * @returns {Promise<{ number: number, base: string, head: string }>}
 */
export async function resolveRelayPullRequest(env, fetchJson = getJson) {
  const token = env.GH_TOKEN ?? '';
  const repo = env.GITHUB_REPOSITORY ?? '';
  const headSha = env.HEAD_SHA ?? '';
  const headRepo = env.HEAD_REPO ?? '';
  const headOwner = env.HEAD_OWNER ?? '';
  const headBranch = env.HEAD_BRANCH ?? '';
  const allowedBases = (env.ALLOWED_BASES ?? 'test main').split(/\s+/).filter(Boolean);
  const relayNumbers = (env.RELAY_PR_NUMBERS ?? '')
    .split(/\s+/)
    .filter((value) => /^[0-9]+$/.test(value));
  if (!token || !REPO_RE.test(repo) || !SHA_RE.test(headSha) || !REPO_RE.test(headRepo)) {
    throw new Error('missing or invalid GH_TOKEN, GITHUB_REPOSITORY, HEAD_SHA or HEAD_REPO');
  }
  const api = `https://api.github.com/repos/${repo}`;
  /** @type {unknown[]} */
  const candidates = [];
  for (const number of relayNumbers.slice(0, 10)) {
    candidates.push(await fetchJson(`${api}/pulls/${number}`, token));
  }
  if (candidates.length === 0 && OWNER_RE.test(headOwner) && headBranch) {
    const head = encodeURIComponent(`${headOwner}:${headBranch}`);
    const list = await fetchJson(`${api}/pulls?state=open&per_page=100&head=${head}`, token);
    if (Array.isArray(list)) candidates.push(...list);
  }
  // Every pull request associated with this sha, from any head repository, so
  // a second open pull request sharing the head is always counted.
  // The list is read to the end. A full page is never taken as complete: the
  // next page is read until a short page arrives, and a list that is still full
  // after ASSOCIATED_PAGE_LIMIT pages is refused, so an open pull request hidden
  // behind closed or merged associations cannot be missed.
  for (let page = 1; ; page += 1) {
    if (page > ASSOCIATED_PAGE_LIMIT) {
      throw new Error('associated pull request list is too long to prove unique');
    }
    const associated = await fetchJson(
      `${api}/commits/${headSha}/pulls?per_page=${ASSOCIATED_PAGE_SIZE}&page=${page}`,
      token,
    );
    if (!Array.isArray(associated)) throw new Error('invalid associated pull request response');
    candidates.push(...associated);
    if (associated.length < ASSOCIATED_PAGE_SIZE) break;
  }
  const picked = selectPullRequest(candidates, { headSha, headRepo, allowedBases });
  if (!picked.ok) throw new Error(picked.reason);
  return { number: picked.number, base: picked.base, head: picked.head };
}

async function main() {
  const picked = await resolveRelayPullRequest(process.env);
  process.stdout.write(`number=${picked.number}\nbase=${picked.base}\nhead=${picked.head}\n`);
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  main().catch((error) => {
    process.stderr.write(`relay resolver: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
