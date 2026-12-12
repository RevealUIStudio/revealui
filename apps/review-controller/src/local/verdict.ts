import type { LaptopManifestBlob, LaptopReviewManifest } from './manifest.js';
import {
  type LaptopFinding,
  parseLaptopModelOutput,
  REVIEW_OUTPUT_INVALID,
} from './model-output.js';
import { PRECHECK_RULES, type PrecheckRule } from './prechecks.js';

/**
 * The verdict is computed by code (plan 1.4), never taken from the model.
 * APPROVE needs all of: no precheck hit, a valid output with matching head
 * and manifest echoes, a model verdict of approve, zero findings, every
 * changed file covered as text, and no stage error. A precheck hit, or input
 * too large or with no text for the model, forces NEEDS_HUMAN whatever the
 * model said. Model text can only add findings; it
 * can never lift a rule.
 */
export const LAPTOP_VERDICTS = ['APPROVE', 'REQUEST_CHANGES', 'NEEDS_HUMAN'] as const;
export type LaptopVerdict = (typeof LAPTOP_VERDICTS)[number];

export const REVIEW_COVERAGE_INCOMPLETE = 'review_coverage_incomplete';
export const REVIEW_NO_FILES = 'review_no_files';
export const MODEL_FINDINGS_PRESENT = 'model_findings_present';
export const MODEL_REQUESTED_CHANGES = 'model_requested_changes';
export const PRECHECK_RULE_UNKNOWN = 'precheck_rule_unknown';

/** Errors the model stage may record. Anything else read back is invalid output. */
export const LAPTOP_STAGE_ERRORS = [
  'review_input_too_large',
  'review_model_failed',
  'review_model_timeout',
  'review_no_reviewable_text',
  REVIEW_OUTPUT_INVALID,
] as const;
export type LaptopStageError = (typeof LAPTOP_STAGE_ERRORS)[number];

/** Stage errors that mean no model could review the input, so a person must. */
export const NEEDS_HUMAN_STAGE_ERRORS: readonly LaptopStageError[] = Object.freeze([
  'review_input_too_large',
  'review_no_reviewable_text',
]);

export interface LaptopVerdictResult {
  verdict: LaptopVerdict;
  /** Machine codes for why the verdict is not APPROVE, sorted, no duplicates. */
  codes: string[];
  /** Precheck rules that fired, sorted, no duplicates. */
  rules: PrecheckRule[];
  /** Validated model findings. Empty when the output was invalid. */
  findings: LaptopFinding[];
  /** Changed paths that were not reviewable as text. */
  uncovered: string[];
}

export interface LaptopVerdictInput {
  manifest: LaptopReviewManifest;
  manifestSha256: string;
  /** Raw model text, or null when the stage made no call or the call failed. */
  modelOutput: string | null;
  stageError: string | null;
}

export function isLaptopStageError(value: unknown): value is LaptopStageError {
  return typeof value === 'string' && LAPTOP_STAGE_ERRORS.some((code) => code === value);
}

function isTextSide(side: LaptopManifestBlob | undefined): boolean {
  return side === undefined || (side.sha256 !== null && side.binary === false);
}

/** Every changed path, both sides of a rename included. */
export function manifestPaths(manifest: LaptopReviewManifest): Set<string> {
  const paths = new Set<string>();
  for (const file of manifest.files) {
    paths.add(file.path);
    if (file.previousPath !== undefined) paths.add(file.previousPath);
  }
  return paths;
}

/**
 * Coverage from the manifest alone, so it never depends on anything the
 * model stage wrote. A file is covered only when every side it has was read
 * and is text, and it has at least one side.
 */
export function laptopCoverage(manifest: LaptopReviewManifest): {
  covered: string[];
  uncovered: string[];
} {
  const covered: string[] = [];
  const uncovered: string[] = [];
  for (const file of manifest.files) {
    const hasSide = file.base !== undefined || file.head !== undefined;
    if (hasSide && isTextSide(file.base) && isTextSide(file.head)) covered.push(file.path);
    else uncovered.push(file.path);
  }
  return { covered, uncovered };
}

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export function computeLaptopVerdict(input: LaptopVerdictInput): LaptopVerdictResult {
  const { manifest } = input;
  const codes: string[] = [];
  const rules: PrecheckRule[] = [];
  for (const hit of manifest.prechecks.hits) {
    const rule = PRECHECK_RULES.find((item) => item === hit?.rule);
    if (rule) rules.push(rule);
    else codes.push(PRECHECK_RULE_UNKNOWN);
  }
  // Input the model could not be asked about at all (too large, or no text to
  // read) needs a person, not a fix round (P3-7).
  const needsHuman =
    manifest.prechecks.needsHuman ||
    manifest.prechecks.hits.length > 0 ||
    NEEDS_HUMAN_STAGE_ERRORS.some((code) => code === input.stageError);

  if (input.stageError !== null)
    codes.push(isLaptopStageError(input.stageError) ? input.stageError : REVIEW_OUTPUT_INVALID);

  let findings: LaptopFinding[] = [];
  let modelApproves = false;
  if (input.modelOutput === null) {
    // A recorded stage error already says why there is no output (P3-5).
    if (input.stageError === null) codes.push(REVIEW_OUTPUT_INVALID);
  } else {
    const parsed = parseLaptopModelOutput(input.modelOutput, {
      headSha: manifest.headSha,
      manifestSha256: input.manifestSha256,
      paths: manifestPaths(manifest),
    });
    if (parsed.ok) {
      findings = parsed.output.findings;
      modelApproves = parsed.output.verdict === 'approve';
      if (!modelApproves) codes.push(MODEL_REQUESTED_CHANGES);
      if (findings.length > 0) codes.push(MODEL_FINDINGS_PRESENT);
    } else {
      codes.push(parsed.code);
    }
  }

  const { uncovered } = laptopCoverage(manifest);
  if (manifest.files.length === 0) codes.push(REVIEW_NO_FILES);
  if (uncovered.length > 0) codes.push(REVIEW_COVERAGE_INCOMPLETE);

  const result = {
    codes: sortedUnique(codes),
    rules: sortedUnique(rules),
    findings,
    uncovered,
  };
  if (needsHuman) return { verdict: 'NEEDS_HUMAN', ...result };
  if (result.codes.length > 0 || !modelApproves || findings.length > 0)
    return { verdict: 'REQUEST_CHANGES', ...result };
  return { verdict: 'APPROVE', ...result };
}
