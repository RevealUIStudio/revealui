#!/usr/bin/env node
/**
 * Resolve the pull request behind a PR Event Relay run, for trusted
 * workflow_run jobs. Reads the GitHub API only. Never reads relay artifacts,
 * logs, or any file from the pull request.
 *
 * Fails closed: exits non-zero unless exactly one open pull request has
 * head.sha equal to the relay run head sha and a base branch in the allowed
 * set. Prints `number=<n>`, `base=<ref>` and `head=<sha>` lines for
 * $GITHUB_OUTPUT.
 *
 * Env: GH_TOKEN, GITHUB_REPOSITORY, HEAD_SHA, HEAD_OWNER, HEAD_BRANCH,
 * RELAY_PR_NUMBERS (space separated numbers from workflow_run.pull_requests,
 * may be empty for fork pull requests), ALLOWED_BASES (default "test main").
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;

/**
 * Pick the single pull request the relay run belongs to.
 * @param {unknown[]} candidates pull request objects from the REST API
 * @param {{ headSha: string, allowedBases: string[] }} expect
 * @returns {{ ok: true, number: number, base: string, head: string } | { ok: false, reason: string }}
 */
export function selectPullRequest(candidates, expect) {
  if (!SHA_RE.test(expect.headSha)) return { ok: false, reason: 'relay head sha is not a full sha' };
  const seen = new Map();
  for (const pr of candidates) {
    if (!pr || typeof pr !== 'object') continue;
    const number = Number(pr.number);
    if (!Number.isSafeInteger(number) || number < 1) continue;
    if (pr.state !== 'open') continue;
    const head = pr.head && typeof pr.head.sha === 'string' ? pr.head.sha : '';
    const base = pr.base && typeof pr.base.ref === 'string' ? pr.base.ref : '';
    if (head !== expect.headSha) continue;
    if (!expect.allowedBases.includes(base)) continue;
    seen.set(number, { number, base, head });
  }
  if (seen.size === 0) return { ok: false, reason: 'no open pull request matches the relay head' };
  if (seen.size > 1) return { ok: false, reason: 'more than one open pull request matches the relay head' };
  const [only] = seen.values();
  return { ok: true, ...only };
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

async function main() {
  const token = process.env.GH_TOKEN ?? '';
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const headSha = process.env.HEAD_SHA ?? '';
  const headOwner = process.env.HEAD_OWNER ?? '';
  const headBranch = process.env.HEAD_BRANCH ?? '';
  const allowedBases = (process.env.ALLOWED_BASES ?? 'test main').split(/\s+/).filter(Boolean);
  const relayNumbers = (process.env.RELAY_PR_NUMBERS ?? '')
    .split(/\s+/)
    .filter((value) => /^[0-9]+$/.test(value));
  if (!token || !REPO_RE.test(repo) || !SHA_RE.test(headSha)) {
    throw new Error('missing or invalid GH_TOKEN, GITHUB_REPOSITORY or HEAD_SHA');
  }
  const api = `https://api.github.com/repos/${repo}`;
  /** @type {unknown[]} */
  const candidates = [];
  for (const number of relayNumbers.slice(0, 10)) {
    candidates.push(await getJson(`${api}/pulls/${number}`, token));
  }
  if (candidates.length === 0 && OWNER_RE.test(headOwner) && headBranch) {
    const head = encodeURIComponent(`${headOwner}:${headBranch}`);
    const list = await getJson(`${api}/pulls?state=open&per_page=100&head=${head}`, token);
    if (Array.isArray(list)) candidates.push(...list);
  }
  const picked = selectPullRequest(candidates, { headSha, allowedBases });
  if (!picked.ok) throw new Error(picked.reason);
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
