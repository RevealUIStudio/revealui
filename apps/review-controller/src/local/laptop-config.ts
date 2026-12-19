import { readFile } from 'node:fs/promises';
import { GitHubAppError } from '../github-app.js';
import { MAX_MODEL_INPUT_BYTES } from '../review-limits.js';
import { LAPTOP_OUTPUT_LIMITS } from './model-output.js';
import { hasExactKeys, isJsonObject, parseStrictJson } from './strict-json.js';
import { isAsciiLetterCode, isDigitCode, isSha256Hex } from './text-shape.js';

/**
 * Laptop model stage settings, read from apps/review-controller/config/
 * laptop-reviewer.json (a gated path). Every value has a ceiling in code, so
 * the file can tighten the stage but never widen the output contract or the
 * model input cap. Unknown keys, missing keys and out of range values throw.
 */
export const LAPTOP_CONFIG_VERSION = 1;

export interface LaptopReviewerConfig {
  version: typeof LAPTOP_CONFIG_VERSION;
  /** Written into model.json so a review names the instructions it used. */
  promptVersion: string;
  maxModelInputBytes: number;
  maxModelOutputBytes: number;
  modelTimeoutMs: number;
  /**
   * sha256 of the qualification record (tool-off probe and adversarial
   * fixture run) for the current model and instructions, or null. Pinned here,
   * in a gated file, so only a reviewed change can qualify the reviewer to
   * post APPROVE. Null means every laptop APPROVE is posted as a COMMENT.
   */
  qualificationSha256: string | null;
}

export const LAPTOP_CONFIG_CEILINGS = Object.freeze({
  maxModelInputBytes: MAX_MODEL_INPUT_BYTES,
  maxModelOutputBytes: LAPTOP_OUTPUT_LIMITS.maxOutputBytes,
  modelTimeoutMs: 15 * 60 * 1000,
  promptVersionChars: 64,
});

const MIN_MODEL_INPUT_BYTES = 4096;
const MIN_MODEL_OUTPUT_BYTES = 1024;
const MIN_MODEL_TIMEOUT_MS = 10_000;

const CONFIG_KEYS = [
  'version',
  'promptVersion',
  'maxModelInputBytes',
  'maxModelOutputBytes',
  'modelTimeoutMs',
  'qualificationSha256',
] as const;

/** Lower case ASCII letters, digits, dot and hyphen; starts with a letter. */
export function isPromptVersion(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > LAPTOP_CONFIG_CEILINGS.promptVersionChars
  )
    return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const lowerLetter = isAsciiLetterCode(code) && code >= 0x61;
    if (index === 0 && !lowerLetter) return false;
    if (!(lowerLetter || isDigitCode(code) || code === 0x2e || code === 0x2d)) return false;
  }
  return true;
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function parseLaptopReviewerConfig(text: string): LaptopReviewerConfig {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch {
    throw new GitHubAppError('invalid_laptop_reviewer_config');
  }
  if (!(isJsonObject(parsed) && hasExactKeys(parsed, CONFIG_KEYS)))
    throw new GitHubAppError('invalid_laptop_reviewer_config');
  const {
    version,
    promptVersion,
    maxModelInputBytes,
    maxModelOutputBytes,
    modelTimeoutMs,
    qualificationSha256,
  } = parsed;
  if (
    version !== LAPTOP_CONFIG_VERSION ||
    !isPromptVersion(promptVersion) ||
    !isIntegerIn(
      maxModelInputBytes,
      MIN_MODEL_INPUT_BYTES,
      LAPTOP_CONFIG_CEILINGS.maxModelInputBytes,
    ) ||
    !isIntegerIn(
      maxModelOutputBytes,
      MIN_MODEL_OUTPUT_BYTES,
      LAPTOP_CONFIG_CEILINGS.maxModelOutputBytes,
    ) ||
    !isIntegerIn(modelTimeoutMs, MIN_MODEL_TIMEOUT_MS, LAPTOP_CONFIG_CEILINGS.modelTimeoutMs) ||
    !(qualificationSha256 === null || isSha256Hex(qualificationSha256))
  )
    throw new GitHubAppError('invalid_laptop_reviewer_config');
  return {
    version: LAPTOP_CONFIG_VERSION,
    promptVersion,
    maxModelInputBytes,
    maxModelOutputBytes,
    modelTimeoutMs,
    qualificationSha256,
  };
}

export async function loadLaptopReviewerConfig(path: string): Promise<LaptopReviewerConfig> {
  return parseLaptopReviewerConfig(await readFile(path, 'utf8'));
}
