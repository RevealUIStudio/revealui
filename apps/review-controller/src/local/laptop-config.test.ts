import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { MAX_MODEL_INPUT_BYTES } from '../review-limits.js';
import {
  isPromptVersion,
  LAPTOP_CONFIG_CEILINGS,
  loadLaptopReviewerConfig,
  parseLaptopReviewerConfig,
} from './laptop-config.js';
import { LAPTOP_OUTPUT_LIMITS } from './model-output.js';

const CONFIG_PATH = new URL('../../config/laptop-reviewer.json', import.meta.url);
const valid = {
  version: 1,
  promptVersion: 'laptop-review-v1',
  maxModelInputBytes: 524288,
  maxModelOutputBytes: 65536,
  modelTimeoutMs: 600000,
  qualificationSha256: '0c8c5431cd7e5a1e9f111f6d5de67d6316d79a92573279d4632383f7f80af76c',
};
const parse = (value: Record<string, unknown>) => () =>
  parseLaptopReviewerConfig(JSON.stringify(value));

describe('laptop reviewer config', () => {
  it('pins the checked-in config file', async () => {
    const text = await readFile(CONFIG_PATH, 'utf8');
    expect(parseLaptopReviewerConfig(text)).toEqual(valid);
    await expect(loadLaptopReviewerConfig(CONFIG_PATH.pathname)).resolves.toEqual(valid);
  });

  it('caps every value at a ceiling in code', () => {
    expect(LAPTOP_CONFIG_CEILINGS.maxModelInputBytes).toBe(MAX_MODEL_INPUT_BYTES);
    expect(LAPTOP_CONFIG_CEILINGS.maxModelOutputBytes).toBe(LAPTOP_OUTPUT_LIMITS.maxOutputBytes);
    expect(parse({ ...valid, maxModelInputBytes: MAX_MODEL_INPUT_BYTES + 1 })).toThrow();
    expect(
      parse({ ...valid, maxModelOutputBytes: LAPTOP_OUTPUT_LIMITS.maxOutputBytes + 1 }),
    ).toThrow();
    expect(
      parse({ ...valid, modelTimeoutMs: LAPTOP_CONFIG_CEILINGS.modelTimeoutMs + 1 }),
    ).toThrow();
  });

  it('refuses values below the floor, non-integers and wrong types', () => {
    expect(parse({ ...valid, maxModelInputBytes: 10 })).toThrow();
    expect(parse({ ...valid, maxModelOutputBytes: 0 })).toThrow();
    expect(parse({ ...valid, modelTimeoutMs: 5 })).toThrow();
    expect(parse({ ...valid, modelTimeoutMs: 600000.5 })).toThrow();
    expect(parse({ ...valid, maxModelInputBytes: '524288' })).toThrow();
    expect(parse({ ...valid, version: 2 })).toThrow();
  });

  it('refuses unknown, missing and duplicate keys', () => {
    expect(parse({ ...valid, tools: ['shell'] })).toThrow();
    const missing: Record<string, unknown> = { ...valid };
    delete missing.modelTimeoutMs;
    expect(parse(missing)).toThrow();
    expect(() =>
      parseLaptopReviewerConfig(`${JSON.stringify(valid).slice(0, -1)},"version":1}`),
    ).toThrow();
    expect(() => parseLaptopReviewerConfig('not json')).toThrow();
    expect(() => parseLaptopReviewerConfig('[]')).toThrow();
  });

  it('ships with the verified qualification pinned and accepts only null or a sha256', () => {
    expect(valid.qualificationSha256).toBe(
      '0c8c5431cd7e5a1e9f111f6d5de67d6316d79a92573279d4632383f7f80af76c',
    );
    expect(parse({ ...valid, qualificationSha256: null })()).toMatchObject({
      qualificationSha256: null,
    });
    expect(parse({ ...valid, qualificationSha256: 'a'.repeat(64) })()).toMatchObject({
      qualificationSha256: 'a'.repeat(64),
    });
    for (const value of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), true, 0, {}]) {
      expect(parse({ ...valid, qualificationSha256: value })).toThrow();
    }
    const missing: Record<string, unknown> = { ...valid };
    delete missing.qualificationSha256;
    expect(parse(missing)).toThrow();
  });

  it('accepts only short lower case prompt version labels', () => {
    for (const value of ['laptop-review-v1', 'a', 'v1.2-x'])
      expect(isPromptVersion(value)).toBe(true);
    for (const value of ['', '1abc', 'Laptop', 'has space', 'x\n', 'a/b', 'x'.repeat(65), 7]) {
      expect(isPromptVersion(value)).toBe(false);
    }
  });
});
