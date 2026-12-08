#!/usr/bin/env node
/**
 * Decide the public result of an issue, pull request, comment, or review
 * leak scan.
 *
 * Outsiders (any author_association other than OWNER, MEMBER, or
 * COLLABORATOR) always produce the same public result. A match is reported
 * only by opening an issue in a separate private repo. If that token or repo
 * name is missing, or the repo is this one, the report is skipped and the
 * public result stays the same.
 *
 * Trusted authors, and code scans, fail closed. An empty pattern list fails
 * closed for them. Pattern text is emitted only as ::add-mask:: commands.
 *
 * Env: CLIENT_LEAK_PATTERNS, LEAK_SCAN_DIR, LEAK_SCAN_PRIVATE_REPORT_TOKEN,
 * LEAK_SCAN_PRIVATE_REPO, LEAK_SCAN_SOURCE_REPO, GITHUB_REPOSITORY,
 * GITHUB_OUTPUT, GITLEAKS_REQUIRED, LEAK_SCAN_PRIVATE_SINK, SCAN_MODE.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const SLUG_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-';
const OUTSIDER_LINE = 'ok';
const CLEAN_LINE = '[client-leak] clean.';
const MATCH_LINE = '[client-leak] matched. Match text withheld.';
const EMPTY_LINE = '::error::client_leak_patterns is empty. Failing closed.';
const REPORT_MISSING_LINE = '::error::gitleaks report missing. Failing closed.';
const UNRESOLVED_LINE = '::error::author association unresolved. Failing closed.';
const API_ROOT = 'https://api.github.com';
const DISPATCH_EVENT = 'leak-scan';
const PAYLOAD_BYTES = 700;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTrustedAssociation(value) {
  return typeof value === 'string' && TRUSTED_ASSOCIATIONS.has(value.trim());
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRepoSlug(value) {
  if (typeof value !== 'string') return false;
  const slash = value.indexOf('/');
  if (slash <= 0 || slash !== value.lastIndexOf('/')) return false;
  return isSlugPart(value.slice(0, slash)) && isSlugPart(value.slice(slash + 1));
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isSlugPart(value) {
  if (value.length < 1 || value.length > 100) return false;
  for (const ch of value) {
    if (!SLUG_CHARS.includes(ch)) return false;
  }
  return true;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function splitLines(text) {
  const lines = [];
  let current = '';
  for (const ch of text) {
    if (ch === '\n') {
      lines.push(current.endsWith('\r') ? current.slice(0, -1) : current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    lines.push(current.endsWith('\r') ? current.slice(0, -1) : current);
  }
  return lines;
}

/**
 * One pattern line is `tag|literal|reason`. A line with no pipe is a literal.
 * @param {unknown} raw
 * @returns {{ tag: string, literal: string, reason: string }[]}
 */
export function parsePatternLines(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const patterns = [];
  for (const line of splitLines(raw)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const first = trimmed.indexOf('|');
    if (first < 0) {
      patterns.push({ tag: '', literal: trimmed, reason: '' });
      continue;
    }
    const second = trimmed.indexOf('|', first + 1);
    const literal =
      second < 0 ? trimmed.slice(first + 1).trim() : trimmed.slice(first + 1, second).trim();
    if (literal === '') continue;
    patterns.push({
      tag: trimmed.slice(0, first).trim(),
      literal,
      reason: second < 0 ? '' : trimmed.slice(second + 1).trim(),
    });
  }
  return patterns;
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeMask(value) {
  let out = '';
  for (const ch of value) {
    if (ch === '%') out += '%25';
    else if (ch === '\r') out += '%0D';
    else if (ch === '\n') out += '%0A';
    else out += ch;
  }
  return out;
}

/**
 * Mask every literal and every full pattern line. The set does not depend on
 * whether the event text matched.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function maskCommands(raw) {
  const values = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== 'string' || value === '' || seen.has(value)) return;
    seen.add(value);
    values.push(`::add-mask::${escapeMask(value)}`);
  };
  if (typeof raw === 'string') {
    for (const line of splitLines(raw)) {
      const trimmed = line.trim();
      if (trimmed !== '') add(trimmed);
    }
  }
  for (const pattern of parsePatternLines(raw)) add(pattern.literal);
  return values;
}

/**
 * @param {{ field?: string, text?: string }[]} parts
 * @param {{ literal: string }[]} patterns
 * @returns {string[]}
 */
export function matchingFields(parts, patterns) {
  const fields = [];
  const seen = new Set();
  for (const part of parts) {
    const text = typeof part.text === 'string' ? part.text : '';
    const field = typeof part.field === 'string' && part.field !== '' ? part.field : 'text';
    if (text === '' || seen.has(field)) continue;
    for (const pattern of patterns) {
      if (pattern.literal !== '' && text.includes(pattern.literal)) {
        seen.add(field);
        fields.push(field);
        break;
      }
    }
  }
  return fields;
}

/**
 * @param {unknown} findings
 * @returns {{ matched: boolean, ruleIds: string[], fields: string[] }}
 */
export function summarizeGitleaks(findings) {
  if (!Array.isArray(findings)) return { matched: false, ruleIds: [], fields: [] };
  const ruleIds = [];
  const fields = [];
  const seenRules = new Set();
  const seenFields = new Set();
  for (const finding of findings) {
    if (!finding || typeof finding !== 'object') continue;
    const ruleId = finding.RuleID;
    if (typeof ruleId === 'string' && ruleId !== '' && !seenRules.has(ruleId)) {
      seenRules.add(ruleId);
      ruleIds.push(ruleId);
    }
    const field = fieldFromGitleaksFile(finding.File);
    if (field !== '' && !seenFields.has(field)) {
      seenFields.add(field);
      fields.push(field);
    }
  }
  return { matched: ruleIds.length > 0, ruleIds: ruleIds.slice(0, 8), fields };
}

/**
 * @param {unknown} file
 * @returns {string}
 */
function fieldFromGitleaksFile(file) {
  if (typeof file !== 'string' || file === '') return '';
  const base = file.split('/').pop() ?? '';
  if (base === 'title.txt' || base.startsWith('title-')) return 'title';
  if (base === 'body.txt' || base.startsWith('body-')) return 'body';
  if (base === 'comment.txt' || base.startsWith('comment-')) return 'comment';
  if (base === 'review-comment.txt' || base.startsWith('review-comment-')) return 'review-comment';
  if (base === 'review.txt' || (base.startsWith('review-') && base.endsWith('.txt'))) return 'review';
  return '';
}

/**
 * @param {{ field: string, text: string }[]} parts
 * @returns {string}
 */
function contentHash(parts) {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part.field);
    hash.update('\0');
    hash.update(part.text);
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * @param {object} input
 * @param {string} input.repo
 * @param {string} input.eventName
 * @param {string} input.number
 * @param {string} input.url
 * @param {string} input.actor
 * @param {string} input.association
 * @param {string[]} input.fields
 * @param {string[]} input.ruleIds
 * @param {string} input.hash
 * @returns {{ title: string, body: string, marker: string }}
 */
export function buildPrivateReport(input) {
  const marker = `leak-scan:${input.hash}`;
  const lines = [
    'A public post matched the leak scan.',
    `Repository: ${input.repo}`,
    `Event: ${input.eventName}`,
    `Number: ${input.number}`,
    `URL: ${input.url}`,
    `Actor: ${input.actor}`,
    `Association: ${input.association}`,
    `Fields: ${input.fields.join(', ')}`,
  ];
  if (input.ruleIds.length > 0) lines.push(`Rules: ${input.ruleIds.join(', ')}`);
  lines.push(`Marker: ${marker}`);
  const where = input.number !== '' ? `${input.repo}#${input.number}` : input.repo;
  return {
    title: `Leak scan signal ${where}`.slice(0, 240),
    body: lines.join('\n'),
    marker,
  };
}

/**
 * @param {object} input
 * @param {unknown} input.association
 * @param {'event' | 'code'} [input.mode]
 * @param {unknown} input.patternsRaw
 * @param {{ field?: string, text?: string }[]} [input.parts]
 * @param {unknown[] | null} [input.gitleaksFindings]
 * @param {boolean} [input.gitleaksRequired]
 * @param {string} [input.repo]
 * @param {string} [input.eventName]
 * @param {string} [input.number]
 * @param {string} [input.url]
 * @param {string} [input.actor]
 * @returns {{
 *   trusted: boolean,
 *   exitCode: number,
 *   conclusion: 'success' | 'failure',
 *   notify: boolean,
 *   marker: string,
 *   lines: string[],
 *   scanner: 'none' | 'patterns' | 'gitleaks' | 'both',
 *   kind: 'outsider' | 'trusted' | 'unresolved',
 *   report: { title: string, body: string, marker: string } | null,
 * }}
 */
export function evaluateScan(input) {
  const mode = input.mode === 'code' ? 'code' : 'event';
  const trusted = mode === 'code' || isTrustedAssociation(input.association);
  const parts = (input.parts ?? []).map((part) => ({
    field: typeof part.field === 'string' ? part.field : 'text',
    text: typeof part.text === 'string' ? part.text : '',
  }));
  const masks = maskCommands(input.patternsRaw);
  const patterns = parsePatternLines(input.patternsRaw);
  const patternFields = matchingFields(parts, patterns);
  const gitleaks = summarizeGitleaks(input.gitleaksFindings);
  const fields = [];
  const seenFields = new Set();
  for (const field of [...patternFields, ...gitleaks.fields]) {
    if (seenFields.has(field)) continue;
    seenFields.add(field);
    fields.push(field);
  }
  const hash = contentHash(parts);
  const notice = `<!-- issue-leak-scan:${hash} -->`;
  const scanner = scannerLabel(patternFields.length > 0, gitleaks.matched);

  if (mode !== 'code' && input.unresolved === true) {
    return {
      trusted: false,
      exitCode: 2,
      conclusion: 'failure',
      notify: false,
      marker: '',
      scanner: 'none',
      kind: 'unresolved',
      lines: [...masks, UNRESOLVED_LINE],
      report: null,
    };
  }

  if (!trusted) {
    const matched = patternFields.length > 0 || gitleaks.matched;
    return {
      trusted: false,
      exitCode: 0,
      conclusion: 'success',
      notify: false,
      marker: '',
      scanner,
      kind: 'outsider',
      lines: [...masks, OUTSIDER_LINE],
      report: matched
        ? buildPrivateReport({
            repo: input.repo ?? '',
            eventName: input.eventName ?? '',
            number: input.number ?? '',
            url: input.url ?? '',
            actor: input.actor ?? '',
            association:
              typeof input.association === 'string' ? input.association.trim() : '',
            fields,
            ruleIds: gitleaks.ruleIds,
            hash,
          })
        : null,
    };
  }

  if (patterns.length === 0) {
    return {
      trusted: true,
      exitCode: 2,
      conclusion: 'failure',
      notify: false,
      marker: '',
      scanner: 'none',
      kind: 'trusted',
      lines: [...masks, EMPTY_LINE],
      report: null,
    };
  }

  if (input.gitleaksRequired === true && input.gitleaksFindings === null) {
    return {
      trusted: true,
      exitCode: 2,
      conclusion: 'failure',
      notify: false,
      marker: '',
      scanner: 'none',
      kind: 'trusted',
      lines: [...masks, REPORT_MISSING_LINE],
      report: null,
    };
  }

  if (patternFields.length > 0 || gitleaks.matched) {
    return {
      trusted: true,
      exitCode: 1,
      conclusion: 'failure',
      notify: true,
      marker: notice,
      scanner,
      kind: 'trusted',
      lines: [...masks, MATCH_LINE],
      report: null,
    };
  }

  return {
    trusted: true,
    exitCode: 0,
    conclusion: 'success',
    notify: false,
    marker: '',
    scanner: 'none',
    kind: 'trusted',
    lines: [...masks, CLEAN_LINE],
    report: null,
  };
}

/**
 * @param {boolean} patternHit
 * @param {boolean} gitleaksHit
 * @returns {'none' | 'patterns' | 'gitleaks' | 'both'}
 */
function scannerLabel(patternHit, gitleaksHit) {
  if (patternHit && gitleaksHit) return 'both';
  if (gitleaksHit) return 'gitleaks';
  if (patternHit) return 'patterns';
  return 'none';
}

/**
 * @param {string} value
 * @returns {string}
 */
function digitsOnly(value) {
  let out = '';
  for (const ch of value) {
    if (ch >= '0' && ch <= '9') out += ch;
  }
  return out;
}

/**
 * @param {string} value
 * @param {number} width
 * @returns {string}
 */
function padField(value, width) {
  const clean = typeof value === 'string' ? value : '';
  let out = '';
  for (const ch of clean) {
    if (SLUG_CHARS.includes(ch) || ch === ' ') out += ch;
    if (out.length === width) break;
  }
  while (out.length < width) out += ' ';
  return out;
}

/**
 * Same JSON byte length for a match and a clean post. The matched flag is
 * the only semantic difference, and it is padded so the body size matches.
 * @param {object} input
 * @returns {string}
 */
export function dispatchBody(input) {
  const payload = {
    event_type: DISPATCH_EVENT,
    client_payload: {
      matched: input.matched === true ? 'yes' : 'no.',
      repository: padField(input.sourceRepo, 80),
      event: padField(input.eventName, 32),
      number: padField(input.number, 12),
      actor: padField(input.actor, 39),
      association: padField(input.association, 24),
      scanner: padField(input.scanner, 8),
      pad: '',
    },
  };
  let json = JSON.stringify(payload);
  if (json.length < PAYLOAD_BYTES) {
    payload.client_payload.pad = 'x'.repeat(PAYLOAD_BYTES - json.length);
    json = JSON.stringify(payload);
  }
  return json;
}

/**
 * One visibility read, then one repository_dispatch, for every outsider
 * event once the token and repo are set. The dispatch is sent for a match
 * and for a clean post. A public repo, or a failed visibility read, skips
 * the dispatch and still does that the same way for both outcomes.
 * The private repo opens an issue only when client_payload.matched is yes.
 * Never throws. Never writes a public log.
 * @param {object} input
 * @param {boolean} input.matched
 * @param {string} input.token
 * @param {string} input.repo
 * @param {string} input.sourceRepo
 * @param {string} [input.eventName]
 * @param {string} [input.number]
 * @param {string} [input.actor]
 * @param {string} [input.association]
 * @param {string} [input.scanner]
 * @param {string} [input.sink]
 * @param {typeof fetch} [input.fetchImpl]
 * @param {(file: string, text: string) => void} [input.writeSink]
 * @returns {Promise<{ sent: boolean, calls: { method: string, url: string }[] }>}
 */
export async function signalOutsider(input) {
  /** @type {{ method: string, url: string }[]} */
  const calls = [];
  try {
    if (input.token === '' || !isRepoSlug(input.repo)) return { sent: false, calls };
    if (input.repo === input.sourceRepo) return { sent: false, calls };
    const body = dispatchBody(input);
    const repoUrl = `${API_ROOT}/repos/${input.repo}`;
    const dispatchUrl = `${repoUrl}/dispatches`;
    if (input.sink) {
      calls.push({ method: 'GET', url: repoUrl });
      calls.push({ method: 'POST', url: dispatchUrl });
      const write = input.writeSink ?? ((file, text) => appendFileSync(file, text));
      write(input.sink, `${JSON.stringify({ calls, body })}\n`);
      return { sent: input.matched === true, calls };
    }
    const fetchImpl = input.fetchImpl ?? fetch;
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${input.token}`,
      'User-Agent': 'revealui-issue-leak-scan',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    calls.push({ method: 'GET', url: repoUrl });
    const visibility = await fetchImpl(repoUrl, { method: 'GET', redirect: 'error', headers });
    let isPrivate = false;
    if (visibility.ok) {
      const data = await visibility.json();
      isPrivate = Boolean(data && data.private === true);
    }
    if (!isPrivate) return { sent: false, calls };
    calls.push({ method: 'POST', url: dispatchUrl });
    await fetchImpl(dispatchUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body,
    });
    return { sent: input.matched === true, calls };
  } catch {
    return { sent: false, calls };
  }
}

/**
 * @param {string} file
 * @param {string[]} lines
 */
function writeOutputs(file, lines) {
  appendFileSync(file, `${lines.join('\n')}\n`);
}

/**
 * @param {unknown} raw
 * @returns {unknown[] | null}
 */
function parseFindings(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : null;
}

async function main() {
  const dir = process.env.LEAK_SCAN_DIR || '/tmp/leak-scan';
  const metaPath = path.join(dir, 'meta.json');
  let meta = {
    association: '',
    number: '',
    url: '',
    actor: '',
    eventName: '',
    repo: '',
    parts: [],
  };
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (parsed && typeof parsed === 'object') meta = { ...meta, ...parsed };
  } catch {
    meta = { ...meta };
  }
  const parts = Array.isArray(meta.parts) ? meta.parts : [];
  let findings = null;
  let findingsKnown = false;
  const reportPath = path.join(dir, 'gitleaks.json');
  try {
    findings = parseFindings(readFileSync(reportPath, 'utf8'));
    findingsKnown = findings !== null;
  } catch {
    findings = null;
    findingsKnown = false;
  }
  const sourceRepo = process.env.LEAK_SCAN_SOURCE_REPO || process.env.GITHUB_REPOSITORY || '';
  const decision = evaluateScan({
    association: meta.association,
    unresolved: meta.unresolved === true,
    mode: process.env.SCAN_MODE === 'code' ? 'code' : 'event',
    patternsRaw: process.env.CLIENT_LEAK_PATTERNS,
    parts,
    gitleaksFindings: findingsKnown ? findings : null,
    gitleaksRequired: process.env.GITLEAKS_REQUIRED === '1',
    repo: sourceRepo,
    eventName: process.env.LEAK_SCAN_EVENT_NAME || process.env.GITHUB_EVENT_NAME || '',
    number: digitsOnly(process.env.LEAK_SCAN_NUMBER || ''),
    url: '',
    actor: process.env.LEAK_SCAN_ACTOR || process.env.GITHUB_ACTOR || '',
  });
  const outputFile = process.env.GITHUB_OUTPUT || '';
  if (outputFile !== '') {
    writeOutputs(outputFile, [
      `notify=${decision.notify ? 'true' : 'false'}`,
      `conclusion=${decision.conclusion}`,
      `marker=${decision.marker}`,
      `number=${digitsOnly(typeof meta.number === 'string' ? meta.number : String(meta.number ?? ''))}`,
    ]);
  }
  writeSync(1, `${decision.lines.join('\n')}\n`);
  printedPublic = true;
  if (decision.kind === 'outsider') {
    await signalOutsider({
      matched: decision.report !== null,
      token: process.env.LEAK_SCAN_PRIVATE_REPORT_TOKEN || '',
      repo: process.env.LEAK_SCAN_PRIVATE_REPO || '',
      sourceRepo,
      eventName: process.env.LEAK_SCAN_EVENT_NAME || process.env.GITHUB_EVENT_NAME || '',
      number: digitsOnly(process.env.LEAK_SCAN_NUMBER || ''),
      actor: process.env.LEAK_SCAN_ACTOR || process.env.GITHUB_ACTOR || '',
      association: process.env.LEAK_SCAN_ASSOCIATION || '',
      scanner: decision.scanner,
      sink: process.env.LEAK_SCAN_PRIVATE_SINK || '',
    });
  }
  process.exit(decision.exitCode);
}

let printedPublic = false;

async function run() {
  try {
    await main();
  } catch {
    if (!printedPublic) writeSync(1, `${OUTSIDER_LINE}\n`);
    process.exit(0);
  }
}

const thisFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === thisFile) {
  run();
}
