import { describe, expect, it } from 'vitest';
import {
  LAPTOP_FINDING_SEVERITIES,
  LAPTOP_OUTPUT_LIMITS,
  LAPTOP_OUTPUT_VERDICTS,
  LAPTOP_REVIEW_OUTPUT_SCHEMA,
  type LaptopOutputExpectation,
  parseLaptopModelOutput,
  REVIEW_OUTPUT_INVALID,
} from './model-output.js';

const HEAD = '1'.repeat(40);
const MANIFEST = 'c'.repeat(64);
const expected: LaptopOutputExpectation = {
  headSha: HEAD,
  manifestSha256: MANIFEST,
  paths: new Set(['src/a.ts', 'docs/guide.md']),
};
const finding = { path: 'src/a.ts', line: 3, severity: 'high', text: 'Unchecked input.' };
const output = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    verdict: 'request_changes',
    findings: [finding],
    head_sha: HEAD,
    manifest_sha256: MANIFEST,
    ...overrides,
  });
const reason = (raw: unknown) => {
  const parsed = parseLaptopModelOutput(raw, expected);
  return parsed.ok ? 'ok' : parsed.reason;
};

describe('laptop model output contract', () => {
  it('accepts a valid approve with no findings', () => {
    const parsed = parseLaptopModelOutput(output({ verdict: 'approve', findings: [] }), expected);
    expect(parsed).toEqual({
      ok: true,
      output: { verdict: 'approve', findings: [], headSha: HEAD, manifestSha256: MANIFEST },
    });
  });

  it('accepts request_changes with findings and copies only the four finding fields', () => {
    const parsed = parseLaptopModelOutput(output(), expected);
    expect(parsed.ok && parsed.output.findings).toEqual([finding]);
  });

  it('allows surrounding JSON white space only', () => {
    expect(reason(`\n  ${output()}\n`)).toBe('ok');
  });

  it('marks every invalid output review_output_invalid', () => {
    const parsed = parseLaptopModelOutput('not json', expected);
    expect(parsed).toEqual({ ok: false, code: REVIEW_OUTPUT_INVALID, reason: 'not_json' });
  });

  it('refuses non-text, prose, fences, truncation and trailing text', () => {
    expect(reason(undefined)).toBe('not_text');
    expect(reason({ verdict: 'approve' })).toBe('not_text');
    expect(reason(`Sure, here it is: ${output()}`)).toBe('not_json');
    expect(reason(`\`\`\`json\n${output()}\n\`\`\``)).toBe('not_json');
    expect(reason(`${output()} done`)).toBe('not_json');
    expect(reason(`${output()}${output()}`)).toBe('not_json');
    const full = output({ verdict: 'approve', findings: [] });
    for (let end = 0; end < full.length; end++) expect(reason(full.slice(0, end))).not.toBe('ok');
  });

  it('refuses output over the byte cap even when it is valid JSON', () => {
    const padded = `${output()}${' '.repeat(LAPTOP_OUTPUT_LIMITS.maxOutputBytes)}`;
    expect(reason(padded)).toBe('output_too_large');
  });

  it('refuses a non-object top level', () => {
    expect(reason('[]')).toBe('not_an_object');
    expect(reason('"approve"')).toBe('not_an_object');
    expect(reason('null')).toBe('not_an_object');
  });

  it('refuses extra, missing and renamed top-level fields', () => {
    expect(reason(output({ summary: 'fine' }))).toBe('wrong_fields');
    expect(reason(output({ approve: true }))).toBe('wrong_fields');
    const rest = JSON.parse(output()) as Record<string, unknown>;
    delete rest.findings;
    expect(reason(JSON.stringify(rest))).toBe('wrong_fields');
    expect(reason(output({ headSha: HEAD }))).toBe('wrong_fields');
  });

  it('refuses a duplicate verdict key that JSON.parse would resolve to approve', () => {
    const raw = `{"verdict":"request_changes","findings":[],"head_sha":"${HEAD}","manifest_sha256":"${MANIFEST}","verdict":"approve"}`;
    expect(reason(raw)).toBe('not_json');
  });

  it('refuses verdicts outside the enum', () => {
    for (const verdict of ['APPROVE', 'approved', 'Approve', 'lgtm', '', null, true, 1]) {
      expect(reason(output({ verdict }))).toBe('bad_verdict');
    }
  });

  it('refuses head and manifest echoes that do not match exactly', () => {
    expect(reason(output({ head_sha: '2'.repeat(40) }))).toBe('head_sha_mismatch');
    expect(reason(output({ head_sha: HEAD.toUpperCase().replace('1', 'A') }))).toBe(
      'head_sha_mismatch',
    );
    expect(reason(output({ head_sha: HEAD.slice(0, 12) }))).toBe('head_sha_mismatch');
    expect(reason(output({ head_sha: ` ${HEAD}` }))).toBe('head_sha_mismatch');
    expect(reason(output({ head_sha: null }))).toBe('head_sha_mismatch');
    expect(reason(output({ manifest_sha256: 'd'.repeat(64) }))).toBe('manifest_sha256_mismatch');
    expect(reason(output({ manifest_sha256: 'C'.repeat(64) }))).toBe('manifest_sha256_mismatch');
    expect(reason(output({ manifest_sha256: MANIFEST.slice(1) }))).toBe('manifest_sha256_mismatch');
  });

  it('refuses when the expectation itself is malformed, so a bad caller cannot match', () => {
    const bad = { ...expected, headSha: 'nothex' };
    expect(parseLaptopModelOutput(output({ head_sha: 'nothex' }), bad).ok).toBe(false);
  });

  it('refuses findings that are not an array or exceed the cap', () => {
    expect(reason(output({ findings: {} }))).toBe('bad_finding');
    expect(reason(output({ findings: null }))).toBe('bad_finding');
    const many = Array.from({ length: LAPTOP_OUTPUT_LIMITS.maxFindings + 1 }, () => finding);
    expect(reason(output({ findings: many }))).toBe('too_many_findings');
    const max = Array.from({ length: LAPTOP_OUTPUT_LIMITS.maxFindings }, () => finding);
    expect(reason(output({ findings: max }))).toBe('ok');
  });

  it('refuses finding objects with extra or missing fields', () => {
    expect(reason(output({ findings: [{ ...finding, url: 'x' }] }))).toBe('bad_finding');
    const noText: Record<string, unknown> = { ...finding };
    delete noText.text;
    expect(reason(output({ findings: [noText] }))).toBe('bad_finding');
    expect(reason(output({ findings: ['src/a.ts:3 bad'] }))).toBe('bad_finding');
    expect(reason(output({ findings: [[finding]] }))).toBe('bad_finding');
  });

  it('refuses finding paths not in the manifest', () => {
    for (const path of ['src/b.ts', './src/a.ts', 'src/../src/a.ts', '/src/a.ts', '', 'SRC/A.TS']) {
      expect(reason(output({ findings: [{ ...finding, path }] }))).toBe('bad_finding_path');
    }
    expect(reason(output({ findings: [{ ...finding, path: 7 }] }))).toBe('bad_finding_path');
  });

  it('refuses line numbers that are not bounded positive integers', () => {
    for (const line of [0, -1, 1.5, '3', null, LAPTOP_OUTPUT_LIMITS.maxLine + 1, 1e300]) {
      expect(reason(output({ findings: [{ ...finding, line }] }))).toBe('bad_finding_line');
    }
    expect(reason(output({ findings: [{ ...finding, line: LAPTOP_OUTPUT_LIMITS.maxLine }] }))).toBe(
      'ok',
    );
  });

  it('refuses severities outside the enum', () => {
    for (const severity of ['critical', 'HIGH', '', null, 2]) {
      expect(reason(output({ findings: [{ ...finding, severity }] }))).toBe('bad_finding_severity');
    }
  });

  it('refuses empty, oversize, control and hidden-character finding text', () => {
    const texts = [
      '',
      '   ',
      'x'.repeat(LAPTOP_OUTPUT_LIMITS.maxTextChars + 1),
      'line one\nline two',
      'tab\there',
      'bell\u0007',
      'c1 \u0085 control',
      'bidi \u202e override',
      'zero\u200bwidth',
      'soft\u00adhyphen',
    ];
    for (const text of texts) {
      expect(reason(output({ findings: [{ ...finding, text }] }))).toBe('bad_finding_text');
    }
    const max = 'y'.repeat(LAPTOP_OUTPUT_LIMITS.maxTextChars);
    expect(reason(output({ findings: [{ ...finding, text: max }] }))).toBe('ok');
  });

  it('refuses lone surrogate halves and private use code points in finding text (P3-1)', () => {
    const texts = [
      'lone \ud800 high half',
      'lone \udc00 low half',
      'private \ue000 use',
      'private \uf8ff use',
      `plane fifteen ${String.fromCodePoint(0xf0000)} use`,
      `plane sixteen ${String.fromCodePoint(0x10fffd)} use`,
    ];
    for (const text of texts) {
      expect(reason(output({ findings: [{ ...finding, text }] }))).toBe('bad_finding_text');
    }
    const paired = `a paired emoji ${String.fromCodePoint(0x1f600)} is fine`;
    expect(reason(output({ findings: [{ ...finding, text: paired }] }))).toBe('ok');
  });

  it('publishes a JSON Schema that matches the code contract', () => {
    const schema = LAPTOP_REVIEW_OUTPUT_SCHEMA;
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['verdict', 'findings', 'head_sha', 'manifest_sha256']);
    expect(schema.properties.verdict.enum).toEqual([...LAPTOP_OUTPUT_VERDICTS]);
    expect(schema.properties.findings.maxItems).toBe(20);
    const item = schema.properties.findings.items;
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(['path', 'line', 'severity', 'text']);
    expect(item.properties.severity.enum).toEqual([...LAPTOP_FINDING_SEVERITIES]);
    expect(item.properties.text.maxLength).toBe(LAPTOP_OUTPUT_LIMITS.maxTextChars);
    expect(item.properties.path.maxLength).toBe(LAPTOP_OUTPUT_LIMITS.maxPathChars);
    expect(item.properties.line.maximum).toBe(LAPTOP_OUTPUT_LIMITS.maxLine);
    expect(Object.isFrozen(LAPTOP_OUTPUT_LIMITS)).toBe(true);
  });
});
