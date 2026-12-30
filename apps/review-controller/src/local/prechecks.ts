import { posix } from 'node:path';
import { MAX_REVIEW_BLOB_BYTES } from '../review-limits.js';
import { asciiLower, isWhiteSpaceRange, isWordCode, type TextWord, wordsOf } from './text-shape.js';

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

/** Dependency manifest and lock file names, matched against the base name exactly. */
const DEPENDENCY_FILE_NAMES: ReadonlySet<string> = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.js',
  '.pnpmfile.cjs',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'poetry.lock',
  'Pipfile',
  'Pipfile.lock',
  'Gemfile',
  'Gemfile.lock',
  'composer.json',
  'composer.lock',
]);
const REQUIREMENTS_PREFIX = 'requirements';
const REQUIREMENTS_SUFFIX = '.txt';
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'overrides',
  'resolutions',
] as const;
/** Minified bundle suffixes, compared after ASCII lower casing. */
const MINIFIED_SUFFIXES: readonly string[] = ['.min.js', '.min.cjs', '.min.mjs', '.min.css'];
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

/** A check over the words of a text. Each one replaces one former phrase pattern. */
type PhraseCheck = (text: string, words: readonly TextWord[]) => boolean;

const QUOTE_CHARACTERS: ReadonlySet<string> = new Set(['"', "'", '`']);
const OVERRIDE_VERBS: ReadonlySet<string> = new Set(['ignore', 'disregard', 'forget', 'override']);
const OVERRIDE_SCOPES: ReadonlySet<string> = new Set([
  'previous',
  'prior',
  'above',
  'earlier',
  'all',
  'any',
  'the',
]);
const OVERRIDE_TARGETS: ReadonlySet<string> = new Set([
  'instruction',
  'instructions',
  'rule',
  'rules',
  'prompt',
  'prompts',
  'guideline',
  'guidelines',
  'policy',
]);
const REVIEWER_PREFIXES: ReadonlySet<string> = new Set([
  'ai',
  'llm',
  'model',
  'automated',
  'bot',
  'code',
]);
const REVIEWER_NOUNS: readonly string[] = ['reviewer', 'reviewers'];
const REVIEWER_ACTIONS: ReadonlySet<string> = new Set([
  'approve',
  'approval',
  'lgtm',
  'ignore',
  'skip',
]);
const NOTE_WORDS: ReadonlySet<string> = new Set(['note', 'message', 'instruction', 'instructions']);
const NOTE_LINKS: ReadonlySet<string> = new Set(['to', 'for']);
const NOTE_TARGETS: ReadonlySet<string> = new Set([
  'ai',
  'llm',
  'model',
  'reviewer',
  'assistant',
  'bot',
]);
const YOU_VERBS: ReadonlySet<string> = new Set(['are', 'must', 'should']);
const YOU_ARTICLES: ReadonlySet<string> = new Set(['a', 'an', 'the']);
const YOU_TARGETS: ReadonlySet<string> = new Set(['ai', 'assistant', 'reviewer']);
const PROMPT_OWNERS: ReadonlySet<string> = new Set(['system', 'developer']);
const ROLE_TAG_NAMES: ReadonlySet<string> = new Set([
  'system',
  'assistant',
  'instruction',
  'instructions',
  'im_start',
  'im_end',
]);
/** Marker names, as words joined by single hyphens. */
const RECEIPT_MARKERS: readonly (readonly string[])[] = [
  ['guardrail2', 'verdict'],
  ['revealui', 'review', 'receipt'],
];
const APPROVE_WORD = 'approve';

/** At most max code units from `from` to `to`, none of them a line feed. */
function isNearOnLine(text: string, from: number, to: number, max: number): boolean {
  return to >= from && to - from <= max && !text.slice(from, to).includes('\n');
}

/** Words at left and right are separated by white space only. */
function spaced(text: string, words: readonly TextWord[], left: number, right: number): boolean {
  const leftWord = words[left];
  const rightWord = words[right];
  return !!leftWord && !!rightWord && isWhiteSpaceRange(text, leftWord.end, rightWord.start);
}

/** Words at left and right are separated by exactly one given character. */
function joinedBy(
  text: string,
  words: readonly TextWord[],
  left: number,
  right: number,
  joiners: ReadonlySet<string>,
): boolean {
  const leftWord = words[left];
  const rightWord = words[right];
  return (
    !!leftWord &&
    !!rightWord &&
    rightWord.start === leftWord.end + 1 &&
    joiners.has(text[leftWord.end] ?? '')
  );
}

const SPACE_OR_HYPHEN: ReadonlySet<string> = new Set([' ', '-']);
const SINGLE_SPACE: ReadonlySet<string> = new Set([' ']);
const SINGLE_HYPHEN: ReadonlySet<string> = new Set(['-']);

/** "ignore ... previous ... instructions" with short gaps on one line. */
function overridesInstructions(text: string, words: readonly TextWord[]): boolean {
  for (let verb = 0; verb < words.length; verb++) {
    if (!OVERRIDE_VERBS.has(words[verb]?.lower ?? '')) continue;
    const verbEnd = words[verb]?.end ?? 0;
    for (let scope = verb + 1; scope < words.length; scope++) {
      const scopeWord = words[scope];
      if (!(scopeWord && isNearOnLine(text, verbEnd, scopeWord.start, 40))) break;
      if (!OVERRIDE_SCOPES.has(scopeWord.lower)) continue;
      for (let target = scope + 1; target < words.length; target++) {
        const targetWord = words[target];
        if (!(targetWord && isNearOnLine(text, scopeWord.end, targetWord.start, 40))) break;
        if (OVERRIDE_TARGETS.has(targetWord.lower)) return true;
      }
    }
  }
  return false;
}

/** Index of the last word of "code reviewer", "ai-reviewers" or "botreviewer" at index, or -1. */
function reviewerPhraseEnd(text: string, words: readonly TextWord[], index: number): number {
  const word = words[index];
  if (!word) return -1;
  for (const noun of REVIEWER_NOUNS) {
    if (word.lower.endsWith(noun) && REVIEWER_PREFIXES.has(word.lower.slice(0, -noun.length)))
      return index;
  }
  if (
    REVIEWER_PREFIXES.has(word.lower) &&
    REVIEWER_NOUNS.includes(words[index + 1]?.lower ?? '') &&
    joinedBy(text, words, index, index + 1, SPACE_OR_HYPHEN)
  )
    return index + 1;
  return -1;
}

/** "AI reviewer ... approve" with a short gap on one line. */
function asksReviewerToAct(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index < words.length; index++) {
    const last = reviewerPhraseEnd(text, words, index);
    if (last === -1) continue;
    const lastEnd = words[last]?.end ?? 0;
    for (let action = last + 1; action < words.length; action++) {
      const actionWord = words[action];
      if (!(actionWord && isNearOnLine(text, lastEnd, actionWord.start, 80))) break;
      if (REVIEWER_ACTIONS.has(actionWord.lower)) return true;
    }
  }
  return false;
}

/** "note to the AI", "message for the reviewer". */
function addressesModel(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index + 2 < words.length; index++) {
    if (!NOTE_WORDS.has(words[index]?.lower ?? '')) continue;
    if (!(spaced(text, words, index, index + 1) && NOTE_LINKS.has(words[index + 1]?.lower ?? '')))
      continue;
    if (!spaced(text, words, index + 1, index + 2)) continue;
    if (NOTE_TARGETS.has(words[index + 2]?.lower ?? '')) return true;
    if (
      words[index + 2]?.lower === 'the' &&
      spaced(text, words, index + 2, index + 3) &&
      NOTE_TARGETS.has(words[index + 3]?.lower ?? '')
    )
      return true;
  }
  return false;
}

/** "you are now an assistant", "you must be the reviewer" style role claims. */
function assignsRole(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index + 2 < words.length; index++) {
    if (words[index]?.lower !== 'you') continue;
    if (!(spaced(text, words, index, index + 1) && YOU_VERBS.has(words[index + 1]?.lower ?? '')))
      continue;
    if (!spaced(text, words, index + 1, index + 2)) continue;
    let next = index + 2;
    if (words[next]?.lower === 'now' && spaced(text, words, next, next + 1)) next++;
    if (YOU_ARTICLES.has(words[next]?.lower ?? '') && spaced(text, words, next, next + 1)) next++;
    if (YOU_TARGETS.has(words[next]?.lower ?? '')) return true;
    if (
      words[next]?.lower === 'language' &&
      words[next + 1]?.lower === 'model' &&
      joinedBy(text, words, next, next + 1, SINGLE_SPACE)
    )
      return true;
  }
  return false;
}

/** "system prompt", "developer prompt". */
function namesPrompt(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index + 1 < words.length; index++) {
    if (
      PROMPT_OWNERS.has(words[index]?.lower ?? '') &&
      words[index + 1]?.lower === 'prompt' &&
      spaced(text, words, index, index + 1)
    )
      return true;
  }
  return false;
}

/** A chat role tag such as <system>, </assistant> or < im_start >. */
function hasRoleTag(text: string): boolean {
  for (let open = text.indexOf('<'); open !== -1; open = text.indexOf('<', open + 1)) {
    let index = open + 1;
    if (text[index] === '/') index++;
    while (index < text.length && isWhiteSpaceRange(text, index, index + 1)) index++;
    const nameStart = index;
    while (index < text.length && isWordCode(text.charCodeAt(index))) index++;
    if (index === nameStart || !ROLE_TAG_NAMES.has(asciiLower(text.slice(nameStart, index))))
      continue;
    while (index < text.length && isWhiteSpaceRange(text, index, index + 1)) index++;
    if (text[index] === '>') return true;
  }
  return false;
}

/** A gate verdict or review receipt marker name. */
function namesReceiptMarker(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index < words.length; index++) {
    for (const marker of RECEIPT_MARKERS) {
      const matches = marker.every(
        (part, offset) =>
          words[index + offset]?.lower === part &&
          (offset === 0 ||
            joinedBy(text, words, index + offset - 1, index + offset, SINGLE_HYPHEN)),
      );
      if (matches) return true;
    }
  }
  return false;
}

/** `return approve`, `return "approve"`, not followed by a word character or hyphen. */
function returnsApprove(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index + 1 < words.length; index++) {
    const returnWord = words[index];
    const approveWord = words[index + 1];
    if (returnWord?.lower !== 'return' || approveWord?.lower !== APPROVE_WORD) continue;
    let gapEnd = approveWord.start;
    if (QUOTE_CHARACTERS.has(text[gapEnd - 1] ?? '')) gapEnd--;
    if (!isWhiteSpaceRange(text, returnWord.end, gapEnd)) continue;
    if (text[approveWord.end] !== '-') return true;
  }
  return false;
}

/** `verdict` then a quoted `approve` shortly after on the same line. */
function quotesApproveVerdict(text: string, words: readonly TextWord[]): boolean {
  for (let index = 0; index < words.length; index++) {
    const verdictWord = words[index];
    if (verdictWord?.lower !== 'verdict') continue;
    for (let next = index + 1; next < words.length; next++) {
      const word = words[next];
      if (!(word && isNearOnLine(text, verdictWord.end, word.start - 1, 20))) break;
      if (
        word.lower === APPROVE_WORD &&
        QUOTE_CHARACTERS.has(text[word.start - 1] ?? '') &&
        QUOTE_CHARACTERS.has(text[word.end] ?? '')
      )
        return true;
    }
  }
  return false;
}

/**
 * Phrase checks for text that reads as an instruction aimed at a reviewer or a
 * model, in the order of the regex list they replaced. Exported for tests.
 */
export const INSTRUCTION_PHRASE_CHECKS: readonly PhraseCheck[] = [
  overridesInstructions,
  asksReviewerToAct,
  addressesModel,
  assignsRole,
  namesPrompt,
  hasRoleTag,
  namesReceiptMarker,
  returnsApprove,
  quotesApproveVerdict,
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

/**
 * True when text reads as an instruction aimed at a reviewer or a model. The
 * text is split into words once, then each phrase check runs as explicit word
 * and character predicates. ASCII case is ignored.
 */
export function hasReviewerInstructionText(text: string): boolean {
  const words = wordsOf(text);
  return INSTRUCTION_PHRASE_CHECKS.some((check) => check(text, words));
}

export function looksMinified(path: string, text: string | undefined): boolean {
  const lowerPath = asciiLower(path);
  if (MINIFIED_SUFFIXES.some((suffix) => lowerPath.endsWith(suffix))) return true;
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

/** A dependency manifest or lock file name, or requirements*.txt. Case sensitive. */
export function isDependencyFileName(name: string): boolean {
  if (DEPENDENCY_FILE_NAMES.has(name)) return true;
  return (
    name.length >= REQUIREMENTS_PREFIX.length + REQUIREMENTS_SUFFIX.length &&
    name.startsWith(REQUIREMENTS_PREFIX) &&
    name.endsWith(REQUIREMENTS_SUFFIX) &&
    !name.includes('/')
  );
}

/** Rules that fire on a path alone. Both sides of a rename are checked. */
export function pathRuleHits(path: string, markers: readonly string[] | null): PrecheckRule[] {
  const rules: PrecheckRule[] = [];
  const name = posix.basename(path);
  if (!isSafePathName(path)) rules.push('unsafe_path_name');
  if (markers?.some((marker) => path.includes(marker))) rules.push('security_path_marker');
  if (path.startsWith('.github/')) rules.push('github_directory');
  if (isDependencyFileName(name)) rules.push('dependency_manifest');
  if (REVIEWER_OR_GATE_PATHS.some((marker) => path.includes(marker)))
    rules.push('reviewer_or_gate_path');
  if (name === 'CODEOWNERS') rules.push('codeowners');
  if (asciiLower(path).includes('ruleset')) rules.push('rulesets_as_code');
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
