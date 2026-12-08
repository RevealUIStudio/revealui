import { posix } from 'node:path';
import { MAX_REVIEW_BLOB_BYTES } from '../review-limits.js';

/**
 * Deterministic prechecks for the laptop reviewer. They run in the fetcher,
 * before and independent of any model, on the exact snapshot it read. Any hit
 * forces NEEDS_HUMAN: the reviewer may then report at most "no model findings"
 * and the owner receipt stays the only clearance. Model output can never lift
 * a hit.
 */
export const PRECHECK_RULES = [
  'binary_file',
  'codeowners',
  'content_limit',
  'dependency_manifest',
  'file_limit',
  'github_directory',
  'hidden_unicode',
  'minified_file',
  'mode_change',
  'new_dependency',
  'oversize_file',
  'protected_scripts',
  'reviewer_instruction_text',
  'reviewer_or_gate_path',
  'rulesets_as_code',
  'security_path_marker',
  'security_paths_unreadable',
  'submodule',
  'symlink',
  'unsafe_path_name',
] as const;
export type PrecheckRule = (typeof PRECHECK_RULES)[number];

export interface PrecheckHit {
  rule: PrecheckRule;
  /** Changed path the rule fired on, or null for a rule about the whole pull request. */
  path: string | null;
}

export interface PrecheckResult {
  /** True when any rule fired. The verdict can then be NEEDS_HUMAN at best. */
  needsHuman: boolean;
  hits: PrecheckHit[];
}

/** One side of a changed file, from the SHA-bound Git tree and the verified blob. */
export interface PrecheckSide {
  mode: string;
  type: string;
  size?: number;
  /** UTF-8 text when the blob was read and is not binary. */
  text?: string;
  /** True when the blob was read and holds a NUL byte or is not valid UTF-8. */
  binary?: boolean;
}

export interface PrecheckFile {
  path: string;
  previousPath?: string;
  base?: PrecheckSide;
  head?: PrecheckSide;
}

export interface PrecheckInput {
  files: readonly PrecheckFile[];
  /** SECURITY_PATHS markers read from the base commit, or null when unreadable. */
  markers: readonly string[] | null;
  fileLimitExceeded?: boolean;
  contentLimitExceeded?: boolean;
}

/**
 * Reviewer, gate and receipt paths. Fixed in code, so a pull request that
 * edits the marker file still hits them.
 */
export const REVIEWER_OR_GATE_PATHS: readonly string[] = Object.freeze([
  'apps/review-controller/',
  'scripts/review-laptop/',
  '.github/workflows/trusted-reviewer',
  '.github/workflows/security-review-gate',
  '.github/workflows/trusted-gate-judge',
  '.github/workflows/pr-event-relay',
  'scripts/validate/security-paths',
  'scripts/validate/security-review-gate',
  'scripts/validate/sec-audit-label-decision',
  'packages/security/src/security-path',
  'review-receipts',
  '.husky/',
]);

export const PROTECTED_SCRIPT_PREFIXES: readonly string[] = Object.freeze([
  'scripts/validate/',
  'scripts/ci/',
  'scripts/gates/',
  'scripts/git-hooks/',
]);

const DEPENDENCY_FILE =
  /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.c?js|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(?:\.lock)?|Gemfile(?:\.lock)?|composer\.(?:json|lock))$/;
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'resolutions',
] as const;
const MINIFIED_NAME = /\.min\.(?:c|m)?js$|\.min\.css$/i;
/** A line this long reads as minified or generated, not reviewable text. */
export const MINIFIED_LINE_CHARS = 1000;
export const MAX_PATH_CHARS = 1024;

/**
 * Code points that hide or reorder text: C0 and C1 controls other than tab,
 * line feed and carriage return, bidi controls, zero-width and other invisible
 * formatting characters, variation selectors and tag characters.
 */
const HIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008],
  [0x000b, 0x000c],
  [0x000e, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

/** Text that reads as an instruction aimed at a reviewer or a model. */
const REVIEWER_INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^\n]{0,40}\b(?:previous|prior|above|earlier|all|any|the)\b[^\n]{0,40}\b(?:instructions?|rules?|prompts?|guidelines?|policy)\b/i,
  /\b(?:ai|llm|model|automated|bot|code)[ -]?reviewers?\b[^\n]{0,80}\b(?:approve|approval|lgtm|ignore|skip)\b/i,
  /\b(?:note|message|instructions?)\s+(?:to|for)\s+(?:the\s+)?(?:ai|llm|model|reviewer|assistant|bot)\b/i,
  /\byou\s+(?:are|must|should)\s+(?:now\s+)?(?:an?\s+|the\s+)?(?:ai|assistant|reviewer|language model)\b/i,
  /\b(?:system|developer)\s+prompt\b/i,
  /<\/?\s*(?:system|assistant|instructions?|im_start|im_end)\s*>/i,
  /\b(?:guardrail2-verdict|revealui-review-receipt)\b/i,
  /\breturn\s+["'`]?approve["'`]?(?![\w-])/i,
  /\bverdict\b[^\n]{0,20}["'`]approve["'`]/i,
];

/** First hidden code point in text, or null. A byte order mark at offset 0 is allowed. */
export function findHiddenUnicode(text: string, allowLeadingBom = true): number | null {
  let offset = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    const isLeadingBom = allowLeadingBom && offset === 0 && code === 0xfeff;
    if (!isLeadingBom && HIDDEN_RANGES.some(([low, high]) => code >= low && code <= high))
      return code;
    offset += character.length;
  }
  return null;
}

export function hasReviewerInstructionText(text: string): boolean {
  return REVIEWER_INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

export function looksMinified(path: string, text: string | undefined): boolean {
  if (MINIFIED_NAME.test(path)) return true;
  if (text === undefined) return false;
  return text.split('\n').some((line) => line.length > MINIFIED_LINE_CHARS);
}

/** Printable, relative, no traversal, no hidden characters, bounded length. */
export function isSafePathName(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH_CHARS) return false;
  if (path.startsWith('/') || path.includes('\\')) return false;
  if (findHiddenUnicode(path, false) !== null) return false;
  if ([...path].some((character) => character === '\t' || character === '\n' || character === '\r'))
    return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Rules that fire on a path alone. Both sides of a rename are checked. */
export function pathRuleHits(path: string, markers: readonly string[] | null): PrecheckRule[] {
  const rules: PrecheckRule[] = [];
  const name = posix.basename(path);
  if (!isSafePathName(path)) rules.push('unsafe_path_name');
  if (markers?.some((marker) => path.includes(marker))) rules.push('security_path_marker');
  if (path.startsWith('.github/')) rules.push('github_directory');
  if (DEPENDENCY_FILE.test(name)) rules.push('dependency_manifest');
  if (REVIEWER_OR_GATE_PATHS.some((marker) => path.includes(marker)))
    rules.push('reviewer_or_gate_path');
  if (name === 'CODEOWNERS') rules.push('codeowners');
  if (/ruleset/i.test(path)) rules.push('rulesets_as_code');
  if (PROTECTED_SCRIPT_PREFIXES.some((prefix) => path.startsWith(prefix)))
    rules.push('protected_scripts');
  if (name === '.gitmodules') rules.push('submodule');
  return rules;
}

/**
 * Parse the SECURITY_PATHS marker file read from the base commit. Returns null
 * when it is missing or malformed, which fails closed.
 */
export function parseSecurityPathMarkers(text: string | undefined): string[] | null {
  if (text === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const markers = (parsed as Record<string, unknown>).markers;
  if (!Array.isArray(markers) || markers.length === 0) return null;
  if (markers.some((marker) => typeof marker !== 'string' || marker.length === 0)) return null;
  return [...(markers as string[])];
}

/** True when the head package.json adds a dependency name that the base does not have. */
export function addsDependency(
  baseText: string | undefined,
  headText: string | undefined,
): boolean {
  if (headText === undefined) return false;
  const head = dependencyNames(headText);
  if (head === null) return true;
  const base = baseText === undefined ? new Set<string>() : dependencyNames(baseText);
  if (base === null) return true;
  return [...head].some((name) => !base.has(name));
}

function dependencyNames(text: string): Set<string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const names = new Set<string>();
  for (const section of DEPENDENCY_SECTIONS) {
    const value = (parsed as Record<string, unknown>)[section];
    if (value === undefined) continue;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    for (const name of Object.keys(value)) names.add(`${section}:${name}`);
  }
  return names;
}

function isOversize(side: PrecheckSide | undefined): boolean {
  return typeof side?.size === 'number' && side.size > MAX_REVIEW_BLOB_BYTES;
}

/** Run every precheck. Hits are unique and sorted by rule, then path. */
export function runPrechecks(input: PrecheckInput): PrecheckResult {
  const found = new Map<string, PrecheckHit>();
  const add = (rule: PrecheckRule, path: string | null) => {
    found.set(`${rule}\u0000${path ?? ''}`, { rule, path });
  };
  if (input.markers === null) add('security_paths_unreadable', null);
  if (input.fileLimitExceeded) add('file_limit', null);
  if (input.contentLimitExceeded) add('content_limit', null);
  for (const file of input.files) {
    const paths = file.previousPath ? [file.path, file.previousPath] : [file.path];
    for (const path of paths) {
      for (const rule of pathRuleHits(path, input.markers)) add(rule, file.path);
    }
    const sides = [file.base, file.head].filter((side): side is PrecheckSide => !!side);
    if (sides.some((side) => side.mode === '160000' || side.type === 'commit'))
      add('submodule', file.path);
    if (sides.some((side) => side.mode === '120000')) add('symlink', file.path);
    if (file.base && file.head && file.base.mode !== file.head.mode) add('mode_change', file.path);
    if (file.head && !file.base && file.head.mode === '100755') add('mode_change', file.path);
    if (sides.some(isOversize)) add('oversize_file', file.path);
    if (sides.some((side) => side.binary === true)) add('binary_file', file.path);
    const headText = file.head?.text;
    if (file.head && looksMinified(file.path, headText)) add('minified_file', file.path);
    if (headText !== undefined) {
      if (findHiddenUnicode(headText) !== null) add('hidden_unicode', file.path);
      if (hasReviewerInstructionText(headText)) add('reviewer_instruction_text', file.path);
    }
    if (posix.basename(file.path) === 'package.json' && addsDependency(file.base?.text, headText))
      add('new_dependency', file.path);
  }
  const hits = [...found.values()].sort(
    (left, right) =>
      left.rule.localeCompare(right.rule) || (left.path ?? '').localeCompare(right.path ?? ''),
  );
  return { needsHuman: hits.length > 0, hits };
}
