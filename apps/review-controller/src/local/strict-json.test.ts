import { describe, expect, it } from 'vitest';
import {
  hasExactKeys,
  isJsonObject,
  parseStrictJson,
  STRICT_JSON_MAX_DEPTH,
  StrictJsonError,
} from './strict-json.js';

const failure = (text: string, maxDepth?: number): string => {
  try {
    parseStrictJson(text, maxDepth);
  } catch (error) {
    if (error instanceof StrictJsonError) return error.code;
    throw error;
  }
  return 'parsed';
};

describe('strict JSON parser', () => {
  it('agrees with JSON.parse on valid documents', () => {
    const documents = [
      '{}',
      '[]',
      ' \t\r\n{"a":1}\n',
      '{"a":[1,2,{"b":null}],"c":true,"d":false}',
      '"plain"',
      '0',
      '-0',
      '12.5e-3',
      '1E+2',
      '-7.25',
      '"esc \\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9 \\uD83D\\uDE00"',
      '"lone \\ud800 surrogate"',
      '{"nested":{"deeper":{"deepest":[[]]}}}',
    ];
    for (const text of documents) {
      expect(JSON.stringify(parseStrictJson(text))).toBe(JSON.stringify(JSON.parse(text)));
    }
  });

  it('refuses duplicate keys at any depth, which JSON.parse would let the last one win', () => {
    expect(failure('{"verdict":"request_changes","verdict":"approve"}')).toBe('duplicate_key');
    expect(failure('{"a":{"b":1,"b":2}}')).toBe('duplicate_key');
    expect(failure('[{"x":1},{"x":2,"x":3}]')).toBe('duplicate_key');
    expect(failure('{"\\u0061":1,"a":2}')).toBe('duplicate_key');
  });

  it('keeps __proto__ as a plain own key and never touches a prototype', () => {
    const value = parseStrictJson('{"__proto__":{"polluted":true},"constructor":1}');
    expect(isJsonObject(value)).toBe(true);
    if (!isJsonObject(value)) return;
    expect(Object.keys(value).sort()).toEqual(['__proto__', 'constructor']);
    expect(Object.getPrototypeOf(value)).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses an integer token that would round past 2 to the 53 (P3-2)', () => {
    expect(failure('9007199254740991')).toBe('parsed');
    expect(failure('-9007199254740991')).toBe('parsed');
    expect(failure('9007199254740992')).toBe('invalid_number');
    expect(failure('{"line":9007199254740993}')).toBe('invalid_number');
    expect(failure('-9007199254740993')).toBe('invalid_number');
    expect(failure('1.5')).toBe('parsed');
    expect(failure('1e3')).toBe('parsed');
  });

  it('limits nesting depth', () => {
    const deep = (levels: number) => `${'['.repeat(levels)}${']'.repeat(levels)}`;
    expect(failure(deep(STRICT_JSON_MAX_DEPTH))).toBe('parsed');
    expect(failure(deep(STRICT_JSON_MAX_DEPTH + 1))).toBe('nesting_too_deep');
    expect(failure('{"a":{"b":{}}}', 2)).toBe('nesting_too_deep');
    expect(failure(deep(100_000))).toBe('nesting_too_deep');
  });

  it('refuses text before or after the document, and a second document', () => {
    expect(failure('```json\n{}\n```')).toBe('unexpected_character');
    expect(failure('Here is the review: {}')).toBe('unexpected_character');
    expect(failure('{} trailing')).toBe('trailing_text');
    expect(failure('{}{}')).toBe('trailing_text');
    expect(failure('true false')).toBe('trailing_text');
    expect(failure('nullx')).toBe('trailing_text');
  });

  it('refuses truncated documents', () => {
    const full = '{"verdict":"approve","findings":[{"path":"a.ts","line":1}]}';
    for (let end = 0; end < full.length; end++) {
      expect(failure(full.slice(0, end))).not.toBe('parsed');
    }
    expect(failure('')).toBe('unexpected_end');
    expect(failure('   ')).toBe('unexpected_end');
  });

  it('refuses grammar JSON does not allow', () => {
    for (const text of [
      "{'a':1}",
      '{a:1}',
      '{"a":1,}',
      '[1,]',
      '[,1]',
      '{"a" 1}',
      'undefined',
      'NaN',
      'Infinity',
      'True',
      '/* c */ {}',
    ]) {
      expect(failure(text)).toBe('unexpected_character');
    }
    for (const text of ['01', '1.', '.5', '-', '-a', '1e', '1e+', '+1', '1.e3']) {
      expect(failure(text)).not.toBe('parsed');
    }
    expect(failure('1e999')).toBe('invalid_number');
  });

  it('refuses raw control characters and bad escapes inside strings', () => {
    expect(failure('"a\nb"')).toBe('unescaped_control_character');
    expect(failure('"a\tb"')).toBe('unescaped_control_character');
    expect(failure('"\u0000"')).toBe('unescaped_control_character');
    expect(failure('"\\x41"')).toBe('invalid_escape');
    expect(failure('"\\u12"')).toBe('invalid_escape');
    expect(failure('"\\u12G4"')).toBe('invalid_escape');
    expect(failure('"unterminated')).toBe('unexpected_end');
  });

  it('checks exact key sets', () => {
    const value = parseStrictJson('{"a":1,"b":2}');
    if (!isJsonObject(value)) throw new Error('expected an object');
    expect(hasExactKeys(value, ['a', 'b'])).toBe(true);
    expect(hasExactKeys(value, ['b', 'a'])).toBe(true);
    expect(hasExactKeys(value, ['a'])).toBe(false);
    expect(hasExactKeys(value, ['a', 'b', 'c'])).toBe(false);
    expect(isJsonObject([])).toBe(false);
    expect(isJsonObject(null)).toBe(false);
  });
});
