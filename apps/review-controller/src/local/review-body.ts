import { GitHubAppError } from '../github-app.js';
import type { LaptopFinding, LaptopFindingSeverity } from './model-output.js';
import { isMintedLaptopReviewDecision, type LaptopReviewDecision } from './qualification.js';
import { isDigitCode, isWhiteSpaceCode } from './text-shape.js';
import type { LaptopVerdict, LaptopVerdictResult } from './verdict.js';

/**
 * The one body builder for every laptop review event (plan section 7, M5,
 * 1.8). APPROVE, REQUEST_CHANGES and COMMENT bodies all go through the same
 * sanitizer and the same final assertion. Line 1 is a one-line JSON binding
 * that code can parse (fix_items carries only path, line and severity). After
 * it come fixed sentences from code and a numbered list built from sanitized
 * fields. Model text can never open an HTML comment, mention anyone, link
 * anywhere, reference another issue or pull request, start a code fence or
 * carry a guardrail or receipt marker. A body that fails the final assertion
 * is never sent. The event is never a free input: it comes only from a
 * decision minted by decideLaptopReview (Security P2-2), so an APPROVE body
 * cannot be built without a passing qualification.
 */
export const LAPTOP_REVIEW_EVENTS = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] as const;
export type LaptopReviewEvent = (typeof LAPTOP_REVIEW_EVENTS)[number];

export const LAPTOP_REVIEW_BODY_VERSION = 1;
export const UNSAFE_REVIEW_BODY = 'unsafe_review_body';

export const LAPTOP_REVIEW_BODY_LIMITS = Object.freeze({
  maxBodyChars: 60_000,
  maxFindingTextChars: 600,
  maxPathChars: 300,
});

/** Case-insensitive markers no laptop body may ever carry. */
export const FORBIDDEN_BODY_MARKERS: readonly string[] = Object.freeze([
  '<!--',
  '-->',
  'guardrail2',
  'revealui-review-receipt',
]);

/** Markers the sanitizer removes from untrusted text. */
const REMOVED_TEXT_MARKERS: readonly string[] = Object.freeze([
  'guardrail2',
  'revealui-review-receipt',
]);
const MARKER_REMOVED = '[marker removed]';
const LINK_REMOVED = '[link removed]';

/** Characters that are replaced in untrusted text before anything else. */
const CHARACTER_REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ['<', '(lt)'],
  ['>', '(gt)'],
  ['@', '(at)'],
  ['`', "'"],
  ['[', '('],
  [']', ')'],
  ['\\', '/'],
  ['&', '(and)'],
  // Security P3: '#123' and 'owner/repo#1' would cross-reference other issues.
  ['#', '(num)'],
]);

/** Characters escaped as \u00XX inside the line 1 JSON. */
const JSON_ESCAPED_CHARACTERS: ReadonlySet<string> = new Set(['<', '>', '@', '`', '&', '#']);

export const NEEDS_HUMAN_SENTENCE =
  'No automated approval: a Security second look and the owner receipt are required.';
export const NOT_QUALIFIED_SENTENCE =
  'The model and the code found no blocking issue, but this reviewer is not qualified to approve yet (tool-off check and adversarial fixtures not pinned), so this is a comment only.';
export const APPROVE_SENTENCE = 'No blocking findings from the model or the code checks.';
export const REQUEST_CHANGES_SENTENCE = 'Changes requested.';
export const REVIEW_FOOTER = 'Automated review. Not an owner approval and not a receipt.';

export interface LaptopReviewBinding {
  version: typeof LAPTOP_REVIEW_BODY_VERSION;
  source: 'laptop';
  repository: string;
  repositoryId: number;
  pullRequest: number;
  headSha: string;
  baseSha: string;
  manifestSha256: string;
  promptVersion: string;
  model: string;
}

export interface LaptopFixItem {
  path: string;
  line: number;
  severity: LaptopFindingSeverity;
}

export interface LaptopReviewBodyInput {
  /** Minted by decideLaptopReview. The event is read from it, never passed in. */
  decision: LaptopReviewDecision;
  binding: LaptopReviewBinding;
  verdict: LaptopVerdictResult;
  /** Every changed path in the manifest. A finding on any other path is dropped. */
  changedPaths: ReadonlySet<string>;
}

function isPrintableAscii(code: number): boolean {
  return code >= 0x20 && code <= 0x7e;
}

function isUrlToken(lowerToken: string): boolean {
  return (
    lowerToken.includes('://') || lowerToken.includes('www.') || lowerToken.includes('mailto:')
  );
}

/**
 * Index of the first 'gh-' (any case) that GitHub would read as an issue
 * reference: a digit follows it and no letter, digit or underscore comes
 * just before it. -1 when there is none. The text is ASCII only.
 */
export function findIssueShorthand(text: string): number {
  const lower = text.toLowerCase();
  let index = lower.indexOf('gh-');
  while (index !== -1) {
    const before = index === 0 ? 0x20 : lower.charCodeAt(index - 1);
    const wordBefore = isDigitCode(before) || (before >= 0x61 && before <= 0x7a) || before === 0x5f;
    if (!wordBefore && isDigitCode(lower.charCodeAt(index + 3))) return index;
    index = lower.indexOf('gh-', index + 1);
  }
  return -1;
}

/** 'GH-12' becomes 'GH 12', so it cannot link an issue. */
function neutralizeIssueShorthand(text: string): string {
  let current = text;
  let index = findIssueShorthand(current);
  while (index !== -1) {
    current = `${current.slice(0, index + 2)} ${current.slice(index + 3)}`;
    index = findIssueShorthand(current);
  }
  return current;
}

/** Replace every case-insensitive occurrence of a marker. The text is ASCII only. */
function removeMarkers(text: string): string {
  let current = text;
  for (const marker of REMOVED_TEXT_MARKERS) {
    let lower = current.toLowerCase();
    let index = lower.indexOf(marker);
    while (index !== -1) {
      current = `${current.slice(0, index)}${MARKER_REMOVED}${current.slice(index + marker.length)}`;
      lower = current.toLowerCase();
      index = lower.indexOf(marker);
    }
  }
  return current;
}

/**
 * Sanitize one untrusted text (model finding text or a file path) for a
 * review body. The result is printable ASCII on one line: anything else
 * becomes '?', white space collapses, HTML angle brackets, mentions,
 * backticks, square brackets and backslashes are replaced, any URL token is
 * replaced, guardrail and receipt markers are removed, and the length is
 * capped.
 */
export function sanitizeReviewText(text: string, maxChars: number): string {
  let ascii = '';
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (isWhiteSpaceCode(code) || code === 0x85 || code === 0x2028 || code === 0x2029) ascii += ' ';
    else if (isPrintableAscii(code)) ascii += CHARACTER_REPLACEMENTS.get(character) ?? character;
    else ascii += '?';
  }
  const tokens = ascii
    .split(' ')
    .filter((token) => token !== '')
    .map((token) => (isUrlToken(token.toLowerCase()) ? LINK_REMOVED : token));
  let result = neutralizeIssueShorthand(removeMarkers(tokens.join(' ')));
  if (result.length > maxChars) result = `${result.slice(0, Math.max(0, maxChars - 3))}...`;
  return result === '' ? '(no text)' : result;
}

/**
 * JSON for line 1: printable ASCII only, with angle brackets, at signs,
 * backticks, ampersands, '#' and the hyphen of any 'gh-' escaped, so line 1
 * can never open a comment, mention anyone or reference an issue, and still
 * parses to the exact values.
 */
export function asciiSafeJson(value: unknown): string {
  const text = JSON.stringify(value);
  let out = '';
  for (let index = 0; index < text.length; index++) {
    const character = text.charAt(index);
    const code = text.charCodeAt(index);
    const issueHyphen = character === '-' && text.slice(index - 2, index).toLowerCase() === 'gh';
    if (!isPrintableAscii(code) || JSON_ESCAPED_CHARACTERS.has(character) || issueHyphen)
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += character;
  }
  return out;
}

/** Fix items for the fix loop: structured fields only, never finding text (plan 11). */
export function laptopFixItems(
  findings: readonly LaptopFinding[],
  changedPaths: ReadonlySet<string>,
): LaptopFixItem[] {
  return findings
    .filter((finding) => changedPaths.has(finding.path))
    .map((finding) => ({ path: finding.path, line: finding.line, severity: finding.severity }));
}

function headline(event: LaptopReviewEvent, verdict: LaptopVerdict): string {
  if (verdict === 'NEEDS_HUMAN') return NEEDS_HUMAN_SENTENCE;
  if (event === 'APPROVE') return APPROVE_SENTENCE;
  if (event === 'REQUEST_CHANGES') return REQUEST_CHANGES_SENTENCE;
  return NOT_QUALIFIED_SENTENCE;
}

/** The disclosure line (Mode A terms control 5). The model id is a checked identifier. */
export function disclosureLine(model: string): string {
  return `Produced by an automated model session (model ${sanitizeReviewText(model, 128)}) run under the repository owner's Mode A session. Not a human review and not an official service of the model provider.`;
}

/**
 * Build the body for the event in a minted decision. Throws
 * unsafe_review_body when the decision was not minted by decideLaptopReview,
 * does not match the verdict or the binding, claims APPROVE without a
 * qualification, or the final assertion fails.
 */
export function buildLaptopReviewBody(input: LaptopReviewBodyInput): string {
  const { decision, binding, verdict, changedPaths } = input;
  if (!isMintedLaptopReviewDecision(decision)) throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  const { event } = decision;
  if (!LAPTOP_REVIEW_EVENTS.includes(event)) throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  if (decision.verdict !== verdict.verdict) throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  if (event === 'APPROVE' && decision.qualified !== true)
    throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  if (decision.boundModel !== binding.model || decision.promptVersion !== binding.promptVersion)
    throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  if (event === 'APPROVE' && verdict.verdict !== 'APPROVE')
    throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  if (event === 'REQUEST_CHANGES' && verdict.verdict !== 'REQUEST_CHANGES')
    throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  if (event === 'COMMENT' && verdict.verdict === 'REQUEST_CHANGES')
    throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  const findings = verdict.findings.filter((finding) => changedPaths.has(finding.path));
  const fixItems = event === 'REQUEST_CHANGES' ? laptopFixItems(findings, changedPaths) : [];
  const lineOne = asciiSafeJson({
    laptop_review: binding,
    event,
    verdict: verdict.verdict,
    codes: verdict.codes,
    rules: verdict.rules,
    fix_items: fixItems,
  });
  const lines = [lineOne, '', headline(event, verdict.verdict)];
  if (verdict.rules.length > 0)
    lines.push(`Rules: ${sanitizeReviewText(verdict.rules.join(', '), 2000)}.`);
  if (verdict.codes.length > 0)
    lines.push(`Codes: ${sanitizeReviewText(verdict.codes.join(', '), 2000)}.`);
  if (verdict.uncovered.length > 0)
    lines.push(`Not reviewable as text: ${verdict.uncovered.length} changed files.`);
  if (findings.length > 0) {
    lines.push('');
    findings.forEach((finding, index) => {
      const path = sanitizeReviewText(
        JSON.stringify(finding.path),
        LAPTOP_REVIEW_BODY_LIMITS.maxPathChars,
      );
      const text = sanitizeReviewText(finding.text, LAPTOP_REVIEW_BODY_LIMITS.maxFindingTextChars);
      lines.push(`${index + 1}. ${path}:${finding.line}, ${finding.severity}, ${text}`);
    });
  }
  lines.push('', disclosureLine(binding.model), REVIEW_FOOTER);
  const body = lines.join('\n');
  assertSafeReviewBody(body);
  return body;
}

/**
 * The final pre-send assertion. Printable ASCII and newlines only, bounded
 * length, no forbidden marker in any case, no mention, no backtick, no '#'
 * or 'GH-<digit>' issue reference, and a line 1 that parses as the binding
 * object.
 */
export function assertSafeReviewBody(body: string): void {
  const fail = (): never => {
    throw new GitHubAppError(UNSAFE_REVIEW_BODY);
  };
  if (body.length === 0 || body.length > LAPTOP_REVIEW_BODY_LIMITS.maxBodyChars) fail();
  for (let index = 0; index < body.length; index++) {
    const code = body.charCodeAt(index);
    if (!(isPrintableAscii(code) || code === 0x0a)) fail();
  }
  const lower = body.toLowerCase();
  if (FORBIDDEN_BODY_MARKERS.some((marker) => lower.includes(marker))) fail();
  if (body.includes('@') || body.includes('`') || body.includes('#')) fail();
  if (findIssueShorthand(body) !== -1) fail();
  const firstLine = body.split('\n')[0] ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine);
  } catch {
    fail();
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Object.hasOwn(parsed, 'laptop_review')
  )
    fail();
}
