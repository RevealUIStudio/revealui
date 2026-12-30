/**
 * Character, word and shape predicates for the laptop reviewer, with no
 * authored regex (fleet rule M2). Word characters and case folding follow the
 * JavaScript regex rules this code replaced (no u flag): a word character is an
 * ASCII letter, digit or underscore, and only ASCII letters fold case.
 */

const CODE_0 = 0x30;
const CODE_9 = 0x39;
const CODE_UPPER_A = 0x41;
const CODE_UPPER_Z = 0x5a;
const CODE_UNDERSCORE = 0x5f;
const CODE_LOWER_A = 0x61;
const CODE_LOWER_F = 0x66;
const CODE_LOWER_Z = 0x7a;
const ASCII_CASE_OFFSET = 0x20;
/** Bounded so String.fromCharCode never receives a huge argument list. */
const LOWER_CHUNK = 4096;

/** The code units JavaScript regex treats as white space. */
const WHITE_SPACE_CODES: ReadonlySet<number> = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
  0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
  0xfeff,
]);

/** One maximal run of word characters, with its ASCII lower case form. */
export interface TextWord {
  start: number;
  end: number;
  lower: string;
}

export function isDigitCode(code: number): boolean {
  return code >= CODE_0 && code <= CODE_9;
}

export function isAsciiLetterCode(code: number): boolean {
  return (
    (code >= CODE_UPPER_A && code <= CODE_UPPER_Z) || (code >= CODE_LOWER_A && code <= CODE_LOWER_Z)
  );
}

export function isWordCode(code: number): boolean {
  return isAsciiLetterCode(code) || isDigitCode(code) || code === CODE_UNDERSCORE;
}

export function isWhiteSpaceCode(code: number): boolean {
  return WHITE_SPACE_CODES.has(code);
}

/** Lower case ASCII letters only. Every other code unit is kept as is. */
export function asciiLower(text: string): string {
  let hasUpper = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= CODE_UPPER_A && code <= CODE_UPPER_Z) {
      hasUpper = true;
      break;
    }
  }
  if (!hasUpper) return text;
  const chunks: string[] = [];
  for (let chunkStart = 0; chunkStart < text.length; chunkStart += LOWER_CHUNK) {
    const codes: number[] = [];
    const chunkEnd = Math.min(text.length, chunkStart + LOWER_CHUNK);
    for (let index = chunkStart; index < chunkEnd; index++) {
      const code = text.charCodeAt(index);
      codes.push(code >= CODE_UPPER_A && code <= CODE_UPPER_Z ? code + ASCII_CASE_OFFSET : code);
    }
    chunks.push(String.fromCharCode(...codes));
  }
  return chunks.join('');
}

/** Drop every white space code unit. */
export function stripWhiteSpace(text: string): string {
  const parts: string[] = [];
  let runStart = 0;
  for (let index = 0; index < text.length; index++) {
    if (!isWhiteSpaceCode(text.charCodeAt(index))) continue;
    if (index > runStart) parts.push(text.slice(runStart, index));
    runStart = index + 1;
  }
  if (runStart === 0) return text;
  if (runStart < text.length) parts.push(text.slice(runStart));
  return parts.join('');
}

/** True when every code unit in [from, to) is white space and the range is not empty. */
export function isWhiteSpaceRange(text: string, from: number, to: number): boolean {
  if (to <= from) return false;
  for (let index = from; index < to; index++) {
    if (!isWhiteSpaceCode(text.charCodeAt(index))) return false;
  }
  return true;
}

/** Lower case hex digits only, with a length from min to max. */
export function isLowerHex(value: unknown, minLength: number, maxLength: number): value is string {
  if (typeof value !== 'string' || value.length < minLength || value.length > maxLength)
    return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (!(isDigitCode(code) || (code >= CODE_LOWER_A && code <= CODE_LOWER_F))) return false;
  }
  return true;
}

/** A git object id: sha1 (40) or sha256 (64) length bounds, lower case hex. */
export function isObjectIdShape(value: unknown): value is string {
  return isLowerHex(value, 40, 64);
}

/** A sha256 hex digest: exactly 64 lower case hex digits. */
export function isSha256Hex(value: unknown): value is string {
  return isLowerHex(value, 64, 64);
}

/** A positive decimal integer with no leading zero. */
export function isPositiveDecimal(text: string): boolean {
  if (text.length === 0 || text.charCodeAt(0) === CODE_0) return false;
  for (let index = 0; index < text.length; index++) {
    if (!isDigitCode(text.charCodeAt(index))) return false;
  }
  return true;
}

/** Every maximal run of word characters in text, in order. */
export function wordsOf(text: string): TextWord[] {
  const words: TextWord[] = [];
  let index = 0;
  while (index < text.length) {
    if (!isWordCode(text.charCodeAt(index))) {
      index++;
      continue;
    }
    const start = index;
    while (index < text.length && isWordCode(text.charCodeAt(index))) index++;
    words.push({ start, end: index, lower: asciiLower(text.slice(start, index)) });
  }
  return words;
}
