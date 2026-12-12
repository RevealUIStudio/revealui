/**
 * Strict JSON parser for untrusted model output, with no authored regex.
 * It accepts exactly the JSON grammar (RFC 8259) and also refuses what
 * JSON.parse lets through silently: duplicate object keys (where the last one
 * would win) and nesting deeper than a fixed limit. Objects are built with a
 * null prototype, so a key such as __proto__ is a plain own property.
 */

export class StrictJsonError extends Error {
  readonly code: StrictJsonFailure;
  constructor(code: StrictJsonFailure) {
    super(code);
    this.name = 'StrictJsonError';
    this.code = code;
  }
}

export type StrictJsonFailure =
  | 'duplicate_key'
  | 'invalid_escape'
  | 'invalid_number'
  | 'nesting_too_deep'
  | 'trailing_text'
  | 'unexpected_character'
  | 'unexpected_end'
  | 'unescaped_control_character';

/** Default nesting limit. The laptop output contract needs a depth of 3. */
export const STRICT_JSON_MAX_DEPTH = 8;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const SLASH = 0x2f;
const COMMA = 0x2c;
const COLON = 0x3a;
const MINUS = 0x2d;
const PLUS = 0x2b;
const DOT = 0x2e;
const DIGIT_0 = 0x30;
const DIGIT_1 = 0x31;
const DIGIT_9 = 0x39;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const LOWER_E = 0x65;
const UPPER_E = 0x45;
const LOWER_U = 0x75;
const FIRST_PRINTABLE = 0x20;

const SIMPLE_ESCAPES: ReadonlyMap<number, string> = new Map([
  [QUOTE, '"'],
  [BACKSLASH, '\\'],
  [SLASH, '/'],
  [0x62, '\b'],
  [0x66, '\f'],
  [0x6e, '\n'],
  [0x72, '\r'],
  [0x74, '\t'],
]);

const LITERALS: ReadonlyArray<readonly [string, true | false | null]> = [
  ['true', true],
  ['false', false],
  ['null', null],
];

function isJsonWhiteSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code: number): boolean {
  return code >= DIGIT_0 && code <= DIGIT_9;
}

function hexValue(code: number): number {
  if (isDigit(code)) return code - DIGIT_0;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}

class StrictJsonParser {
  private index = 0;

  constructor(
    private readonly text: string,
    private readonly maxDepth: number,
  ) {}

  parseDocument(): unknown {
    this.skipWhiteSpace();
    const value = this.parseValue(0);
    this.skipWhiteSpace();
    if (this.index !== this.text.length) throw new StrictJsonError('trailing_text');
    return value;
  }

  private peek(): number {
    if (this.index >= this.text.length) throw new StrictJsonError('unexpected_end');
    return this.text.charCodeAt(this.index);
  }

  private skipWhiteSpace(): void {
    while (this.index < this.text.length && isJsonWhiteSpace(this.text.charCodeAt(this.index)))
      this.index++;
  }

  private expect(code: number): void {
    if (this.peek() !== code) throw new StrictJsonError('unexpected_character');
    this.index++;
  }

  private parseValue(depth: number): unknown {
    const code = this.peek();
    if (code === OPEN_BRACE) return this.parseObject(depth + 1);
    if (code === OPEN_BRACKET) return this.parseArray(depth + 1);
    if (code === QUOTE) return this.parseString();
    if (code === MINUS || isDigit(code)) return this.parseNumber();
    for (const [word, value] of LITERALS) {
      if (this.text.startsWith(word, this.index)) {
        this.index += word.length;
        return value;
      }
    }
    throw new StrictJsonError('unexpected_character');
  }

  private parseObject(depth: number): Record<string, unknown> {
    if (depth > this.maxDepth) throw new StrictJsonError('nesting_too_deep');
    this.index++;
    const result = Object.create(null) as Record<string, unknown>;
    this.skipWhiteSpace();
    if (this.peek() === CLOSE_BRACE) {
      this.index++;
      return result;
    }
    for (;;) {
      if (this.peek() !== QUOTE) throw new StrictJsonError('unexpected_character');
      const key = this.parseString();
      if (Object.hasOwn(result, key)) throw new StrictJsonError('duplicate_key');
      this.skipWhiteSpace();
      this.expect(COLON);
      this.skipWhiteSpace();
      result[key] = this.parseValue(depth);
      this.skipWhiteSpace();
      const next = this.peek();
      this.index++;
      if (next === CLOSE_BRACE) return result;
      if (next !== COMMA) throw new StrictJsonError('unexpected_character');
      this.skipWhiteSpace();
    }
  }

  private parseArray(depth: number): unknown[] {
    if (depth > this.maxDepth) throw new StrictJsonError('nesting_too_deep');
    this.index++;
    const result: unknown[] = [];
    this.skipWhiteSpace();
    if (this.peek() === CLOSE_BRACKET) {
      this.index++;
      return result;
    }
    for (;;) {
      result.push(this.parseValue(depth));
      this.skipWhiteSpace();
      const next = this.peek();
      this.index++;
      if (next === CLOSE_BRACKET) return result;
      if (next !== COMMA) throw new StrictJsonError('unexpected_character');
      this.skipWhiteSpace();
    }
  }

  private parseString(): string {
    this.index++;
    const parts: string[] = [];
    let runStart = this.index;
    for (;;) {
      const code = this.peek();
      if (code === QUOTE) {
        parts.push(this.text.slice(runStart, this.index));
        this.index++;
        return parts.join('');
      }
      if (code < FIRST_PRINTABLE) throw new StrictJsonError('unescaped_control_character');
      if (code !== BACKSLASH) {
        this.index++;
        continue;
      }
      parts.push(this.text.slice(runStart, this.index));
      this.index++;
      const escapeCode = this.peek();
      const simple = SIMPLE_ESCAPES.get(escapeCode);
      if (simple !== undefined) {
        parts.push(simple);
        this.index++;
      } else if (escapeCode === LOWER_U) {
        this.index++;
        let unit = 0;
        for (let digit = 0; digit < 4; digit++) {
          const value = hexValue(this.peek());
          if (value < 0) throw new StrictJsonError('invalid_escape');
          unit = unit * 16 + value;
          this.index++;
        }
        parts.push(String.fromCharCode(unit));
      } else {
        throw new StrictJsonError('invalid_escape');
      }
      runStart = this.index;
    }
  }

  private parseNumber(): number {
    const start = this.index;
    if (this.peek() === MINUS) this.index++;
    const first = this.peek();
    if (first === DIGIT_0) {
      this.index++;
    } else if (first >= DIGIT_1 && first <= DIGIT_9) {
      this.skipDigits();
    } else {
      throw new StrictJsonError('invalid_number');
    }
    let integerToken = true;
    if (this.index < this.text.length && this.text.charCodeAt(this.index) === DOT) {
      integerToken = false;
      this.index++;
      if (this.skipDigits() === 0) throw new StrictJsonError('invalid_number');
    }
    if (this.index < this.text.length) {
      const code = this.text.charCodeAt(this.index);
      if (code === LOWER_E || code === UPPER_E) {
        integerToken = false;
        this.index++;
        if (this.index < this.text.length) {
          const sign = this.text.charCodeAt(this.index);
          if (sign === PLUS || sign === MINUS) this.index++;
        }
        if (this.skipDigits() === 0) throw new StrictJsonError('invalid_number');
      }
    }
    const value = Number(this.text.slice(start, this.index));
    if (!Number.isFinite(value)) throw new StrictJsonError('invalid_number');
    // An integer token past 2 to the 53 would round silently (P3-2), so it is
    // refused rather than read as a nearby value.
    if (integerToken && !Number.isSafeInteger(value)) throw new StrictJsonError('invalid_number');
    return value;
  }

  private skipDigits(): number {
    const start = this.index;
    while (this.index < this.text.length && isDigit(this.text.charCodeAt(this.index))) this.index++;
    return this.index - start;
  }
}

/**
 * Parse one JSON document. Throws StrictJsonError on any grammar error,
 * duplicate key, nesting past maxDepth, or text after the document.
 */
export function parseStrictJson(text: string, maxDepth: number = STRICT_JSON_MAX_DEPTH): unknown {
  return new StrictJsonParser(text, maxDepth).parseDocument();
}

/** A parsed JSON object: not null, not an array. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when the object has exactly these own keys, no more and no fewer. */
export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
