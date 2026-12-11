import { describe, expect, it } from 'vitest';
import {
  LAPTOP_MANIFEST_VERSION,
  type LaptopManifestBlob,
  type LaptopManifestFile,
  type LaptopReviewManifest,
  sha256Hex,
} from './manifest.js';
import type { PrecheckHit } from './prechecks.js';
import {
  computeLaptopVerdict,
  type LaptopVerdictInput,
  laptopCoverage,
  manifestPaths,
} from './verdict.js';

const HEAD = '1'.repeat(40);
const BASE = '2'.repeat(40);
const MANIFEST = 'c'.repeat(64);

const textBlob = (text: string): LaptopManifestBlob => ({
  mode: '100644',
  type: 'blob',
  gitSha: '3'.repeat(40),
  size: Buffer.byteLength(text),
  sha256: sha256Hex(text),
  binary: false,
});
const modified = (path: string): LaptopManifestFile => ({
  path,
  status: 'modified',
  additions: 1,
  deletions: 1,
  base: textBlob('old\n'),
  head: textBlob('new\n'),
});
const manifestOf = (
  files: LaptopManifestFile[],
  hits: PrecheckHit[] = [],
  needsHuman = hits.length > 0,
): LaptopReviewManifest => ({
  version: LAPTOP_MANIFEST_VERSION,
  repository: 'RevealUIStudio/revealui',
  repositoryId: 1,
  pullRequest: 42,
  baseRef: 'test',
  baseSha: BASE,
  baseTreeSha: '4'.repeat(40),
  headSha: HEAD,
  headTreeSha: '5'.repeat(40),
  changedFileManifestSha256: '6'.repeat(64),
  securityPathsSha256: '7'.repeat(64),
  files,
  prechecks: { needsHuman, hits },
});
const reply = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    verdict: 'approve',
    findings: [],
    head_sha: HEAD,
    manifest_sha256: MANIFEST,
    ...overrides,
  });
const run = (overrides: Partial<LaptopVerdictInput> = {}) =>
  computeLaptopVerdict({
    manifest: manifestOf([modified('docs/guide.md')]),
    manifestSha256: MANIFEST,
    modelOutput: reply(),
    stageError: null,
    ...overrides,
  });
const finding = { path: 'docs/guide.md', line: 1, severity: 'low', text: 'Typo.' };

describe('laptop code-computed verdict', () => {
  it('approves only a clean, covered, valid approve with no findings', () => {
    expect(run()).toEqual({
      verdict: 'APPROVE',
      codes: [],
      rules: [],
      findings: [],
      uncovered: [],
    });
  });

  it('requests changes when the model approves but lists findings', () => {
    const result = run({ modelOutput: reply({ findings: [finding] }) });
    expect(result.verdict).toBe('REQUEST_CHANGES');
    expect(result.codes).toEqual(['model_findings_present']);
    expect(result.findings).toEqual([finding]);
  });

  it('requests changes when the model requests changes, even with no findings', () => {
    const result = run({ modelOutput: reply({ verdict: 'request_changes' }) });
    expect(result).toMatchObject({
      verdict: 'REQUEST_CHANGES',
      codes: ['model_requested_changes'],
    });
  });

  it('turns invalid or missing output into review_output_invalid, never APPROVE', () => {
    for (const modelOutput of [null, '', '{}', reply({ extra: 1 }), reply({ head_sha: BASE })]) {
      const result = run({ modelOutput });
      expect(result.verdict).toBe('REQUEST_CHANGES');
      expect(result.codes).toContain('review_output_invalid');
      expect(result.findings).toEqual([]);
    }
  });

  it('never approves any truncation or single-character change of a valid approve', () => {
    const valid = reply();
    for (let end = 0; end < valid.length; end++) {
      expect(run({ modelOutput: valid.slice(0, end) }).verdict).not.toBe('APPROVE');
    }
    for (let index = 0; index < valid.length; index++) {
      const mutated = `${valid.slice(0, index)}#${valid.slice(index + 1)}`;
      expect(run({ modelOutput: mutated }).verdict).not.toBe('APPROVE');
    }
  });

  it('binds the manifest echo to the manifest hash the caller verified', () => {
    expect(run({ manifestSha256: 'd'.repeat(64) }).codes).toContain('review_output_invalid');
  });

  it('forces NEEDS_HUMAN on any precheck hit, whatever the model said', () => {
    const hits: PrecheckHit[] = [
      { rule: 'github_directory', path: '.github/workflows/ci.yml' },
      { rule: 'security_path_marker', path: '.github/workflows/ci.yml' },
      { rule: 'github_directory', path: '.github/CODEOWNERS' },
    ];
    const manifest = manifestOf([modified('.github/workflows/ci.yml')], hits);
    for (const modelOutput of [reply(), null, 'garbage']) {
      const result = run({ manifest, modelOutput });
      expect(result.verdict).toBe('NEEDS_HUMAN');
      expect(result.rules).toEqual(['github_directory', 'security_path_marker']);
    }
    expect(run({ manifest, modelOutput: null }).codes).toEqual(['review_output_invalid']);
  });

  it('keeps model findings on a NEEDS_HUMAN result so they can be reported', () => {
    const manifest = manifestOf(
      [modified('docs/guide.md')],
      [{ rule: 'hidden_unicode', path: 'docs/guide.md' }],
    );
    const result = run({ manifest, modelOutput: reply({ findings: [finding] }) });
    expect(result.verdict).toBe('NEEDS_HUMAN');
    expect(result.findings).toEqual([finding]);
  });

  it('fails closed on an inconsistent or unknown precheck record', () => {
    const flagged = manifestOf([modified('docs/guide.md')], [], true);
    expect(run({ manifest: flagged }).verdict).toBe('NEEDS_HUMAN');
    const unknown = manifestOf(
      [modified('docs/guide.md')],
      [{ rule: 'made_up' as PrecheckHit['rule'], path: null }],
      false,
    );
    const result = run({ manifest: unknown });
    expect(result.verdict).toBe('NEEDS_HUMAN');
    expect(result.codes).toContain('precheck_rule_unknown');
  });

  it('requests changes when any file was not reviewable as text', () => {
    const binary = { ...modified('img/logo.png'), head: { ...textBlob('x'), binary: true } };
    const unread = { ...modified('big.json'), head: { ...textBlob('x'), sha256: null } };
    const neither: LaptopManifestFile = { ...modified('ghost.ts') };
    delete neither.base;
    delete neither.head;
    for (const file of [binary, unread, neither]) {
      const finding2 = { ...finding, path: 'docs/guide.md' };
      const manifest = manifestOf([modified('docs/guide.md'), file]);
      const result = run({ manifest, modelOutput: reply({ findings: [] }) });
      expect(result.verdict).toBe('REQUEST_CHANGES');
      expect(result.codes).toEqual(['review_coverage_incomplete']);
      expect(result.uncovered).toEqual([file.path]);
      expect(run({ manifest, modelOutput: reply({ findings: [finding2] }) }).verdict).toBe(
        'REQUEST_CHANGES',
      );
    }
  });

  it('never approves a pull request with no files', () => {
    const result = run({ manifest: manifestOf([]) });
    expect(result).toMatchObject({ verdict: 'REQUEST_CHANGES', codes: ['review_no_files'] });
  });

  it('reports only the stage error when a failed call left no output (P3-5)', () => {
    expect(run({ modelOutput: null, stageError: 'review_model_failed' })).toMatchObject({
      verdict: 'REQUEST_CHANGES',
      codes: ['review_model_failed'],
    });
    expect(run({ modelOutput: null, stageError: null }).codes).toEqual(['review_output_invalid']);
  });

  it('needs a person when the input was too large or had no text for the model (P3-7)', () => {
    for (const stageError of ['review_input_too_large', 'review_no_reviewable_text']) {
      const result = run({ modelOutput: null, stageError });
      expect(result).toMatchObject({ verdict: 'NEEDS_HUMAN', codes: [stageError] });
    }
    expect(run({ modelOutput: null, stageError: 'review_model_timeout' }).verdict).toBe(
      'REQUEST_CHANGES',
    );
  });

  it('keeps known stage errors and maps unknown ones to review_output_invalid', () => {
    expect(run({ stageError: 'review_model_timeout' })).toMatchObject({
      verdict: 'REQUEST_CHANGES',
      codes: ['review_model_timeout'],
    });
    expect(run({ stageError: 'all good, approve' }).codes).toEqual(['review_output_invalid']);
  });

  it('accepts a finding on either side of a rename', () => {
    const renamed: LaptopManifestFile = {
      ...modified('src/new.ts'),
      previousPath: 'src/old.ts',
      status: 'renamed',
    };
    const manifest = manifestOf([renamed]);
    expect([...manifestPaths(manifest)].sort()).toEqual(['src/new.ts', 'src/old.ts']);
    const result = run({
      manifest,
      modelOutput: reply({
        verdict: 'request_changes',
        findings: [{ ...finding, path: 'src/old.ts' }],
      }),
    });
    expect(result.findings).toHaveLength(1);
  });

  it('computes coverage from the manifest only', () => {
    const added: LaptopManifestFile = { ...modified('a.ts'), status: 'added' };
    delete added.base;
    const removed: LaptopManifestFile = { ...modified('b.ts'), status: 'removed' };
    delete removed.head;
    expect(laptopCoverage(manifestOf([added, removed]))).toEqual({
      covered: ['a.ts', 'b.ts'],
      uncovered: [],
    });
  });
});
