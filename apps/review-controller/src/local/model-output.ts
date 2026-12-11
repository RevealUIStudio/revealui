import { findHiddenUnicode } from './prechecks.js';
import { hasExactKeys, isJsonObject, parseStrictJson, StrictJsonError } from './strict-json.js';
import { isObjectIdShape, isSha256Hex } from './text-shape.js';

/**
 * The laptop reviewer's model output contract (plan 1.3, M2). The model
 * returns one strict JSON object and nothing else. Code outside the model
 * parses and validates it. Any invalid, truncated, oversize or extra-field
 * output, or a head or manifest echo that does not match, is rejected with
 * review_output_invalid and can never lead to APPROVE.
 */
export const LAPTOP_OUTPUT_VERDICTS = ['approve', 'request_changes'] as const;
export type LaptopOutputVerdict = (typeof LAPTOP_OUTPUT_VERDICTS)[number];

export const LAPTOP_FINDING_SEVERITIES = ['blocking', 'high', 'medium', 'low'] as const;
export type LaptopFindingSeverity = (typeof LAPTOP_FINDING_SEVERITIES)[number];

/** Contract bounds. Fixed in code: a config file cannot widen them. */
export const LAPTOP_OUTPUT_LIMITS = Object.freeze({
  maxOutputBytes: 64 * 1024,
  maxFindings: 20,
  maxPathChars: 1024,
  maxLine: 1_000_000,
  maxTextChars: 1000,
});

export const REVIEW_OUTPUT_INVALID = 'review_output_invalid';

const TOP_LEVEL_KEYS = ['verdict', 'findings', 'head_sha', 'manifest_sha256'] as const;
const FINDING_KEYS = ['path', 'line', 'severity', 'text'] as const;

/**
 * JSON Schema for the same contract, for a backend that can enforce a
 * schema and for the model instructions. The code validator below is the
 * authority; the schema never replaces it.
 */
export const LAPTOP_REVIEW_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [...TOP_LEVEL_KEYS],
  properties: {
    verdict: { type: 'string', enum: [...LAPTOP_OUTPUT_VERDICTS] },
    findings: {
      type: 'array',
      maxItems: LAPTOP_OUTPUT_LIMITS.maxFindings,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [...FINDING_KEYS],
        properties: {
          path: { type: 'string', minLength: 1, maxLength: LAPTOP_OUTPUT_LIMITS.maxPathChars },
          line: { type: 'integer', minimum: 1, maximum: LAPTOP_OUTPUT_LIMITS.maxLine },
          severity: { type: 'string', enum: [...LAPTOP_FINDING_SEVERITIES] },
          text: { type: 'string', minLength: 1, maxLength: LAPTOP_OUTPUT_LIMITS.maxTextChars },
        },
      },
    },
    head_sha: { type: 'string', minLength: 40, maxLength: 64 },
    manifest_sha256: { type: 'string', minLength: 64, maxLength: 64 },
  },
});

export interface LaptopFinding {
  path: string;
  line: number;
  severity: LaptopFindingSeverity;
  text: string;
}

export interface LaptopModelOutput {
  verdict: LaptopOutputVerdict;
  findings: LaptopFinding[];
  headSha: string;
  manifestSha256: string;
}

export type LaptopOutputInvalidReason =
  | 'bad_finding'
  | 'bad_finding_line'
  | 'bad_finding_path'
  | 'bad_finding_severity'
  | 'bad_finding_text'
  | 'bad_verdict'
  | 'head_sha_mismatch'
  | 'manifest_sha256_mismatch'
  | 'not_an_object'
  | 'not_json'
  | 'not_text'
  | 'output_too_large'
  | 'too_many_findings'
  | 'wrong_fields';

export type LaptopOutputParse =
  | { ok: true; output: LaptopModelOutput }
  | { ok: false; code: typeof REVIEW_OUTPUT_INVALID; reason: LaptopOutputInvalidReason };

export interface LaptopOutputExpectation {
  headSha: string;
  manifestSha256: string;
  /** Every changed path in the manifest, both sides of a rename included. */
  paths: ReadonlySet<string>;
}

function invalid(reason: LaptopOutputInvalidReason): LaptopOutputParse {
  return { ok: false, code: REVIEW_OUTPUT_INVALID, reason };
}

function isMember<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && list.some((item) => item === value);
}

/** C0 and C1 control characters, delete included. */
function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Lone surrogate halves and private use code points (P3-1). Neither has a
 * meaning a reader can check, so finding text may not carry them.
 */
function hasLoneSurrogateOrPrivateUse(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (
      (code >= 0xd800 && code <= 0xdfff) ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code >= 0xf0000 && code <= 0xffffd) ||
      (code >= 0x100000 && code <= 0x10fffd)
    )
      return true;
  }
  return false;
}

function isBoundedText(value: unknown, maxChars: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxChars &&
    value.trim().length > 0 &&
    !hasControlCharacter(value) &&
    !hasLoneSurrogateOrPrivateUse(value) &&
    findHiddenUnicode(value, false) === null
  );
}

function parseFinding(
  value: unknown,
  paths: ReadonlySet<string>,
): LaptopFinding | LaptopOutputInvalidReason {
  if (!(isJsonObject(value) && hasExactKeys(value, FINDING_KEYS))) return 'bad_finding';
  const { path, line, severity, text } = value;
  if (!(isBoundedText(path, LAPTOP_OUTPUT_LIMITS.maxPathChars) && paths.has(path)))
    return 'bad_finding_path';
  if (
    typeof line !== 'number' ||
    !Number.isSafeInteger(line) ||
    line < 1 ||
    line > LAPTOP_OUTPUT_LIMITS.maxLine
  )
    return 'bad_finding_line';
  if (!isMember(LAPTOP_FINDING_SEVERITIES, severity)) return 'bad_finding_severity';
  if (!isBoundedText(text, LAPTOP_OUTPUT_LIMITS.maxTextChars)) return 'bad_finding_text';
  return { path, line, severity, text };
}

/**
 * Parse and validate raw model output against the contract and the exact
 * head and manifest it was asked to review. Never throws.
 */
export function parseLaptopModelOutput(
  raw: unknown,
  expected: LaptopOutputExpectation,
): LaptopOutputParse {
  if (typeof raw !== 'string') return invalid('not_text');
  if (Buffer.byteLength(raw, 'utf8') > LAPTOP_OUTPUT_LIMITS.maxOutputBytes)
    return invalid('output_too_large');
  let parsed: unknown;
  try {
    parsed = parseStrictJson(raw);
  } catch (error) {
    if (error instanceof StrictJsonError) return invalid('not_json');
    throw error;
  }
  if (!isJsonObject(parsed)) return invalid('not_an_object');
  if (!hasExactKeys(parsed, TOP_LEVEL_KEYS)) return invalid('wrong_fields');
  const { verdict, findings, head_sha: headSha, manifest_sha256: manifestSha256 } = parsed;
  if (!isMember(LAPTOP_OUTPUT_VERDICTS, verdict)) return invalid('bad_verdict');
  if (
    !(isObjectIdShape(headSha) && isObjectIdShape(expected.headSha) && headSha === expected.headSha)
  )
    return invalid('head_sha_mismatch');
  if (
    !(
      isSha256Hex(manifestSha256) &&
      isSha256Hex(expected.manifestSha256) &&
      manifestSha256 === expected.manifestSha256
    )
  )
    return invalid('manifest_sha256_mismatch');
  if (!Array.isArray(findings)) return invalid('bad_finding');
  if (findings.length > LAPTOP_OUTPUT_LIMITS.maxFindings) return invalid('too_many_findings');
  const checked: LaptopFinding[] = [];
  for (const item of findings) {
    const finding = parseFinding(item, expected.paths);
    if (typeof finding === 'string') return invalid(finding);
    checked.push(finding);
  }
  return { ok: true, output: { verdict, findings: checked, headSha, manifestSha256 } };
}
