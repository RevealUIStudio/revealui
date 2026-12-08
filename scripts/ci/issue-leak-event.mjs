#!/usr/bin/env node
/**
 * Turn a GitHub event into the text the leak scan reads.
 *
 * Issue and comment text comes from the event payload. Pull request, review,
 * and review comment text arrives through workflow_run of the PR Event Relay,
 * which does not carry the body, so this resolves the open pull request and
 * reads that text from the API. Only the text the event author wrote is
 * included. Nothing from the payload is written to the log.
 *
 * Env: GITHUB_EVENT_PATH, GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GH_TOKEN,
 * LEAK_SCAN_DIR.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRepoSlug, isTrustedAssociation } from './issue-leak-scan.mjs';
import { selectPullRequest } from './resolve-relay-pr.mjs';

const API_ROOT = 'https://api.github.com';
const SLUG_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-';
const HEX = '0123456789abcdef';
const BRANCH_CHARS = `${SLUG_CHARS}/`;
const ALLOWED_BASES = ['test', 'main'];
const REVIEW_WINDOW_BEFORE_MS = 2 * 60 * 60 * 1000;
const REVIEW_WINDOW_AFTER_MS = 15 * 60 * 1000;
const PREPARED_LINE = 'prepared';

/**
 * @param {string} value
 * @param {string} chars
 * @param {number} max
 * @returns {boolean}
 */
function charsOnly(value, chars, max) {
  if (value.length < 1 || value.length > max) return false;
  for (const ch of value) {
    if (!chars.includes(ch)) return false;
  }
  return true;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isLogin(value) {
  return typeof value === 'string' && charsOnly(value, SLUG_CHARS, 39);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isBranch(value) {
  if (typeof value !== 'string') return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('..')) return false;
  return charsOnly(value, BRANCH_CHARS, 255);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isFullSha(value) {
  return typeof value === 'string' && value.length === 40 && charsOnly(value, HEX, 40);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function asText(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function asNumber(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) return '';
  return String(number);
}

/**
 * @param {string} eventName
 * @param {string} repo
 * @returns {object}
 */
function emptyMeta(eventName, repo) {
  return {
    association: '',
    unresolved: true,
    number: '',
    url: '',
    actor: '',
    eventName,
    repo,
    parts: [],
  };
}

/**
 * @param {unknown} value
 * @returns {{ association: string, unresolved: boolean }}
 */
function resolution(value) {
  const association = asText(value).trim();
  return { association, unresolved: association === '' };
}

/**
 * @param {unknown} item
 * @returns {number}
 */
function itemTime(item) {
  if (!item || typeof item !== 'object') return 0;
  const stamp = Date.parse(
    asText(item.submitted_at) || asText(item.updated_at) || asText(item.created_at),
  );
  return Number.isFinite(stamp) ? stamp : 0;
}

/**
 * Reviews or review comments written by the actor who triggered the relay.
 * Prefer items near the run time. Otherwise keep the latest item by that actor.
 * Bot authors are left out.
 * @param {unknown[]} items
 * @param {string} actor
 * @param {string} runIso
 * @returns {object[]}
 */
export function selectActorItems(items, actor, runIso) {
  if (!isLogin(actor)) return [];
  const owned = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const user = item.user;
    if (!user || typeof user !== 'object') continue;
    if (user.type === 'Bot') continue;
    if (user.login !== actor) continue;
    owned.push(item);
  }
  if (owned.length === 0) return [];
  const runMs = Date.parse(runIso);
  if (Number.isFinite(runMs)) {
    const inWindow = owned.filter((item) => {
      const stamp = itemTime(item);
      return stamp >= runMs - REVIEW_WINDOW_BEFORE_MS && stamp <= runMs + REVIEW_WINDOW_AFTER_MS;
    });
    if (inWindow.length > 0) return inWindow;
  }
  let best = owned[0];
  let bestMs = itemTime(best);
  for (const item of owned.slice(1)) {
    const stamp = itemTime(item);
    if (stamp >= bestMs) {
      best = item;
      bestMs = stamp;
    }
  }
  return [best];
}

/**
 * @param {object} event
 * @param {string} repo
 * @returns {object}
 */
function metaFromIssue(event, repo) {
  const issue = event.issue && typeof event.issue === 'object' ? event.issue : {};
  return {
    ...resolution(issue.author_association),
    number: asNumber(issue.number),
    url: asText(issue.html_url),
    actor: asText(issue.user && issue.user.login),
    eventName: 'issues',
    repo,
    parts: [
      { field: 'title', text: asText(issue.title) },
      { field: 'body', text: asText(issue.body) },
    ],
  };
}

/**
 * @param {object} event
 * @param {string} repo
 * @returns {object}
 */
function metaFromComment(event, repo) {
  const comment = event.comment && typeof event.comment === 'object' ? event.comment : {};
  const issue = event.issue && typeof event.issue === 'object' ? event.issue : {};
  if (comment.user && comment.user.type === 'Bot') return emptyMeta('issue_comment', repo);
  return {
    ...resolution(comment.author_association),
    number: asNumber(issue.number),
    url: asText(comment.html_url) || asText(issue.html_url),
    actor: asText(comment.user && comment.user.login),
    eventName: 'issue_comment',
    repo,
    parts: [{ field: 'comment', text: asText(comment.body) }],
  };
}

/**
 * @param {object} pull
 * @param {string} repo
 * @returns {object}
 */
function metaFromPull(pull, repo) {
  return {
    ...resolution(pull.author_association),
    number: asNumber(pull.number),
    url: asText(pull.html_url),
    actor: asText(pull.user && pull.user.login),
    eventName: 'pull_request',
    repo,
    parts: [
      { field: 'title', text: asText(pull.title) },
      { field: 'body', text: asText(pull.body) },
    ],
  };
}

/**
 * @param {object[]} items
 * @param {string} field
 * @param {object} pull
 * @param {string} eventName
 * @param {string} repo
 * @returns {object}
 */
function metaFromAuthoredItems(items, field, pull, eventName, repo) {
  let association = '';
  for (const item of items) {
    const next = asText(item.author_association);
    if (isTrustedAssociation(next)) {
      association = next;
      break;
    }
    if (association === '' && next !== '') association = next;
  }
  const first = items[0] ?? {};
  const resolved = resolution(association);
  return {
    ...resolved,
    number: asNumber(pull.number),
    url: asText(first.html_url) || asText(pull.html_url),
    actor: asText(first.user && first.user.login),
    eventName,
    repo,
    parts: items.map((item) => ({ field, text: asText(item.body) })),
  };
}

/**
 * Build the scan metadata from an event. `fetched` supplies API payloads for
 * workflow_run. Direct issue events ignore it.
 * @param {string} eventName
 * @param {object} event
 * @param {string} repo
 * @param {{ pull?: object | null, reviews?: unknown[], reviewComments?: unknown[] }} [fetched]
 * @returns {object}
 */
export function buildMeta(eventName, event, repo, fetched = {}) {
  if (eventName === 'issues') return metaFromIssue(event, repo);
  if (eventName === 'issue_comment') return metaFromComment(event, repo);
  if (eventName !== 'workflow_run') return emptyMeta(eventName, repo);
  const wr = event.workflow_run;
  if (!wr || typeof wr !== 'object') return emptyMeta(eventName, repo);
  const pull = fetched.pull;
  if (!pull || typeof pull !== 'object') return emptyMeta(eventName, repo);
  if (wr.event === 'pull_request') return metaFromPull(pull, repo);
  const actor = asText(wr.actor && wr.actor.login);
  const runIso = asText(wr.run_started_at) || asText(wr.created_at);
  if (wr.event === 'pull_request_review') {
    const items = selectActorItems(fetched.reviews ?? [], actor, runIso);
    if (items.length === 0) return emptyMeta(eventName, repo);
    return metaFromAuthoredItems(items, 'review', pull, 'pull_request_review', repo);
  }
  if (wr.event === 'pull_request_review_comment') {
    const items = selectActorItems(fetched.reviewComments ?? [], actor, runIso);
    if (items.length === 0) return emptyMeta(eventName, repo);
    return metaFromAuthoredItems(items, 'review-comment', pull, 'pull_request_review_comment', repo);
  }
  return emptyMeta(eventName, repo);
}

/**
 * @param {string} url
 * @param {string} token
 * @param {typeof fetch} fetchImpl
 */
async function getJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: 'error',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'revealui-issue-leak-scan',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) return null;
  return response.json();
}

/**
 * @param {object} wr
 * @param {string} repo
 * @param {string} token
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<object | null>}
 */
async function fetchPull(wr, repo, token, fetchImpl) {
  if (!isFullSha(wr.head_sha)) return null;
  const api = `${API_ROOT}/repos/${repo}`;
  const candidates = [];
  const listed = Array.isArray(wr.pull_requests) ? wr.pull_requests : [];
  for (const item of listed.slice(0, 10)) {
    const number = asNumber(item && item.number);
    if (number === '') continue;
    const data = await getJson(`${api}/pulls/${number}`, token, fetchImpl);
    if (data && typeof data === 'object') candidates.push(data);
  }
  const headOwner = wr.head_repository && wr.head_repository.owner && wr.head_repository.owner.login;
  const headBranch = wr.head_branch;
  if (candidates.length === 0 && isLogin(headOwner) && isBranch(headBranch)) {
    const head = encodeURIComponent(`${headOwner}:${headBranch}`);
    const list = await getJson(
      `${api}/pulls?state=open&per_page=100&head=${head}`,
      token,
      fetchImpl,
    );
    if (Array.isArray(list)) candidates.push(...list);
  }
  const picked = selectPullRequest(candidates, { headSha: wr.head_sha, allowedBases: ALLOWED_BASES });
  if (!picked.ok) return null;
  return candidates.find((pull) => pull && pull.number === picked.number) ?? null;
}

/**
 * @param {object} input
 * @param {string} input.eventName
 * @param {object} input.event
 * @param {string} input.repo
 * @param {string} [input.token]
 * @param {typeof fetch} [input.fetchImpl]
 * @returns {Promise<object>}
 */
export async function prepareMeta(input) {
  const repo = input.repo;
  if (input.eventName !== 'workflow_run') {
    return buildMeta(input.eventName, input.event, repo);
  }
  const token = input.token ?? '';
  if (token === '' || !isRepoSlug(repo)) return emptyMeta(input.eventName, repo);
  const wr = input.event.workflow_run;
  if (!wr || typeof wr !== 'object') return emptyMeta(input.eventName, repo);
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const pull = await fetchPull(wr, repo, token, fetchImpl);
    if (!pull) return emptyMeta(input.eventName, repo);
    let reviews = [];
    let reviewComments = [];
    if (wr.event === 'pull_request_review') {
      const data = await getJson(
        `${API_ROOT}/repos/${repo}/pulls/${pull.number}/reviews?per_page=100`,
        token,
        fetchImpl,
      );
      if (Array.isArray(data)) reviews = data;
    } else if (wr.event === 'pull_request_review_comment') {
      const data = await getJson(
        `${API_ROOT}/repos/${repo}/pulls/${pull.number}/comments?per_page=100&sort=created&direction=desc`,
        token,
        fetchImpl,
      );
      if (Array.isArray(data)) reviewComments = data;
    }
    return buildMeta(input.eventName, input.event, repo, { pull, reviews, reviewComments });
  } catch {
    return emptyMeta(input.eventName, repo);
  }
}

/**
 * @param {string} dir
 * @param {object} meta
 */
export function writePrepared(dir, meta) {
  const files = path.join(dir, 'files');
  mkdirSync(files, { recursive: true, mode: 0o700 });
  const counts = new Map();
  for (const part of meta.parts) {
    const field = typeof part.field === 'string' && part.field !== '' ? part.field : 'text';
    const seen = (counts.get(field) ?? 0) + 1;
    counts.set(field, seen);
    const name = seen === 1 && field !== 'review' ? `${field}.txt` : `${field}-${seen}.txt`;
    writeFileSync(path.join(files, name), typeof part.text === 'string' ? part.text : '', {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta), { encoding: 'utf8', mode: 0o600 });
}

async function main() {
  const dir = process.env.LEAK_SCAN_DIR || '/tmp/leak-scan';
  const eventPath = process.env.GITHUB_EVENT_PATH || '';
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const repo = process.env.GITHUB_REPOSITORY || '';
  let event = {};
  try {
    if (eventPath !== '') event = JSON.parse(readFileSync(eventPath, 'utf8'));
  } catch {
    event = {};
  }
  const meta = await prepareMeta({
    eventName,
    event: event && typeof event === 'object' ? event : {},
    repo,
    token: process.env.GH_TOKEN || '',
  });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writePrepared(dir, meta);
  writeSignalEnv(meta);
  process.stdout.write(`${PREPARED_LINE}\n`);
}

const SIGNAL_EVENTS = new Set([
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
]);
const SIGNAL_ASSOCIATIONS = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
  'CONTRIBUTOR',
  'NONE',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'MANNEQUIN',
]);

/**
 * Identifiers only. The post text stays in the scan file and is not copied
 * into the environment the next step sends on the wire.
 * @param {object} meta
 */
function writeSignalEnv(meta) {
  const file = process.env.GITHUB_ENV || '';
  if (file === '') return;
  const lines = [];
  const number = asNumber(meta.number);
  if (number !== '') lines.push(`LEAK_SCAN_NUMBER=${number}`);
  const eventName = asText(meta.eventName);
  if (SIGNAL_EVENTS.has(eventName)) lines.push(`LEAK_SCAN_EVENT_NAME=${eventName}`);
  const association = asText(meta.association).trim();
  if (SIGNAL_ASSOCIATIONS.has(association)) lines.push(`LEAK_SCAN_ASSOCIATION=${association}`);
  const actor = asText(meta.actor);
  if (isLogin(actor)) lines.push(`LEAK_SCAN_ACTOR=${actor}`);
  if (lines.length === 0) return;
  appendFileSync(file, `${lines.join('\n')}\n`);
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  main()
    .catch(() => {
      process.stdout.write(`${PREPARED_LINE}\n`);
      process.exit(0);
    });
}
