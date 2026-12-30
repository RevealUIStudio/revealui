import { describe, expect, it } from 'vitest';
import { isSpoolEntryName } from './spool.js';
import {
  asciiLower,
  isObjectIdShape,
  isPositiveDecimal,
  isSha256Hex,
  isWhiteSpaceCode,
  isWordCode,
  stripWhiteSpace,
  wordsOf,
} from './text-shape.js';

const SHA1 = 'a'.repeat(40);
const SHA256 = 'f'.repeat(64);

describe('laptop reviewer text shapes', () => {
  it('treats exactly the regex white space code units as white space', () => {
    const spaces = [
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f,
      0x205f, 0x3000, 0xfeff,
    ];
    for (const code of spaces) expect(isWhiteSpaceCode(code)).toBe(true);
    for (const code of [0x41, 0x85, 0x180e, 0x200b, 0x200c])
      expect(isWhiteSpaceCode(code)).toBe(false);
    expect(stripWhiteSpace('QUJD\nREVG\r\n Rw==\u00a0')).toBe('QUJDREVGRw==');
    expect(stripWhiteSpace('QUJD')).toBe('QUJD');
  });

  it('uses ASCII word characters and ASCII only case folding', () => {
    expect(isWordCode('_'.charCodeAt(0))).toBe(true);
    expect(isWordCode('-'.charCodeAt(0))).toBe(false);
    expect(isWordCode(0xe9)).toBe(false);
    expect(asciiLower('SyStem \u212a \u0130')).toBe('system \u212a \u0130');
    expect(wordsOf('Ignore, all_RULES-x\u00e9y').map((word) => word.lower)).toEqual([
      'ignore',
      'all_rules',
      'x',
      'y',
    ]);
  });

  it('accepts lower case hex object ids and digests only', () => {
    expect(isObjectIdShape(SHA1)).toBe(true);
    expect(isObjectIdShape(SHA256)).toBe(true);
    expect(isObjectIdShape('a'.repeat(39))).toBe(false);
    expect(isObjectIdShape('a'.repeat(65))).toBe(false);
    expect(isObjectIdShape('A'.repeat(40))).toBe(false);
    expect(isObjectIdShape(`${SHA1}\n`)).toBe(false);
    expect(isObjectIdShape(40)).toBe(false);
    expect(isSha256Hex(SHA256)).toBe(true);
    expect(isSha256Hex(SHA1)).toBe(false);
    expect(isPositiveDecimal('3220')).toBe(true);
    expect(isPositiveDecimal('0')).toBe(false);
    expect(isPositiveDecimal('01')).toBe(false);
    expect(isPositiveDecimal('')).toBe(false);
  });

  it('accepts spool entry names with four hyphen separated parts only', () => {
    expect(isSpoolEntryName(`RevealUIStudio-revealui-3220-${SHA1}`)).toBe(true);
    expect(isSpoolEntryName(`a.b-x_y-1-${SHA256}`)).toBe(true);
    expect(isSpoolEntryName(`a-b-c-3220-${SHA1}`)).toBe(false);
    expect(isSpoolEntryName(`-revealui-3220-${SHA1}`)).toBe(false);
    expect(isSpoolEntryName(`owner-revealui-0-${SHA1}`)).toBe(false);
    expect(isSpoolEntryName(`owner-re\u00e9-1-${SHA1}`)).toBe(false);
    expect(isSpoolEntryName(`owner-revealui-1-${SHA1.toUpperCase()}`)).toBe(false);
  });
});
