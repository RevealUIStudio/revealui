import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  migrateGapYaml,
  PLANNING_YAML_LIMITS,
  parseGapYaml,
  parsePlanningYaml,
  serializeGapYaml,
} from '../planning-yaml.js';

const seed =
  'id: GAP-999\nname: "Unicode 葉: punctuation"\nstatus: open\npriority: high\nowner: agent\n';
describe('canonical planning YAML', () => {
  it('roundtrips comments, punctuation, URLs, Unicode, narratives, arrays and unknown nested shapes', () => {
    const input =
      seed +
      '# preserved\nnotes: |\n  first: paragraph\n  https://example.invalid/a:b\nblocked-by: [GAP-001]\nclose-evidence:\n  kind: pr\n  refs: [synthetic#1]\ncustom:\n  nested: [false, 2, null]\n';
    const record = parseGapYaml(input, 'fixture.yml', 'GAP-999');
    const output = serializeGapYaml({ ...record, name: 'Updated: quoted # text' }, input);
    expect(parseGapYaml(output)).toEqual({ ...record, name: 'Updated: quoted # text' });
    expect(output).toContain('# preserved');
    expect(parseGapYaml(serializeGapYaml(record))).toEqual(record);
  });
  for (const [suffix, code] of [
    ['status: closed\n', 'duplicate_key'],
    ['notes: &source [one]\ncopy: *source\n', 'tag_anchor'],
    ['notes: !custom value\n', 'tag_resolve_failed'],
    ['notes: .inf\n', 'scalar'],
    ['nested:\n  __proto__: unsafe\n', 'key'],
    ['notes: unquoted: punctuation\n', ''],
  ])
    it(`rejects unsupported or ambiguous source ${code || 'syntax'}`, () => {
      expect(() => parseGapYaml(seed + suffix, 'private.yml')).toThrow('private.yml:');
    });
  it('rejects missing fields, mismatched identity and untyped pickup authority', () => {
    expect(() => parseGapYaml('id: GAP-999\nname: X\n')).toThrow('gap_required_fields');
    expect(() => parseGapYaml(seed, 'fixture.yml', 'GAP-998')).toThrow('gap_invalid_id');
    expect(() => parseGapYaml(`${seed}agent-free-surface: "false"\n`)).toThrow(
      'gap_free_surface_boolean',
    );
  });
  it('rejects multiple documents, nonmapping roots, legacy directives and structure limits', () => {
    for (const source of [`${seed}---\nnext: 1\n`, '[one]\n', `%YAML 1.1\n---\n${seed}`])
      expect(() => parseGapYaml(source)).toThrow();
    expect(() => parseGapYaml(`${seed}notes: ${'x'.repeat(PLANNING_YAML_LIMITS.bytes)}\n`)).toThrow(
      'planning_yaml_bytes',
    );
    expect(() => parsePlanningYaml(`notes: ${'['.repeat(40)}null${']'.repeat(40)}\n`)).toThrow(
      'planning_yaml_structure_limit',
    );
  });
  it('retains cancelled historical status and keeps dates as strings', () => {
    const record = parseGapYaml(`${seed.replace('open', 'cancelled')}closed-date: 2026-03-18\n`);
    expect(record.status).toBe('cancelled');
    expect(record['closed-date']).toBe('2026-03-18');
  });
  it('rejects tagged and anchored keys at every mapping depth', () => {
    for (const suffix of [
      '&key notes: value\n',
      '!!str notes: value\n',
      'custom:\n  &key notes: value\n',
      'custom:\n  !!str notes: value\n',
    ])
      expect(() => parseGapYaml(seed + suffix)).toThrow('planning_yaml_key');
  });
  it('holds unknown statuses and refuses identity changes through the serializer', () => {
    expect(() => parseGapYaml(seed.replace('status: open', 'status: hidden'))).toThrow(
      'gap_invalid_status',
    );
    expect(() => serializeGapYaml({ ...parseGapYaml(seed), id: 'GAP-998' }, seed)).toThrow(
      'gap_identity_immutable',
    );
  });
  it('rejects missing authoring fields and malformed dates before closure classification', () => {
    expect(() => parseGapYaml(seed.replace('owner: agent\n', ''))).toThrow('gap_required_fields');
    expect(() => parseGapYaml(seed.replace('priority: high\n', ''))).toThrow('gap_required_fields');
    for (const value of ['false', '2026-02-30', '[2026-09-11]', '2026-13-01'])
      expect(() => parseGapYaml(`${seed}closed-date: ${value}\n`)).toThrow('gap_invalid_date');
    expect(parseGapYaml(`${seed}closed-date: 2024-02-29\n`)['closed-date']).toBe('2024-02-29');
  });
  it('returns coded errors for deeply nested bounded input without exposing its content', () => {
    const source = `notes: ${'['.repeat(20000)}private-narrative${']'.repeat(20000)}\n`;
    try {
      parsePlanningYaml(source, 'deep.yml');
      throw new Error('accepted');
    } catch (error) {
      expect(String(error)).toMatch(
        /planning_yaml_(parse_limit|structure_limit|resource_exhaustion)/,
      );
      expect(String(error)).not.toContain('private-narrative');
    }
  });
  it('binds reviewed lossless grammar migrations to original bytes and authority', () => {
    const source = `${seed}notes: unquoted: narrative\n`;
    const before = 'unquoted: narrative';
    const start = source.indexOf(before);
    const plan = {
      sourceSha256: createHash('sha256').update(source).digest('hex'),
      expectedId: 'GAP-999',
      expectedStatus: 'open' as const,
      edits: [
        {
          start,
          end: start + before.length,
          before,
          after: JSON.stringify(before),
          reason: 'quote original narrative punctuation',
        },
      ],
    };
    const result = migrateGapYaml(source, plan);
    expect(result.record.notes).toBe(before);
    expect(result.record.id).toBe('GAP-999');
    expect(result.evidence.changes).toHaveLength(1);
    expect(() => migrateGapYaml(`${source}\n`, plan)).toThrow('gap_migration_stale_source');
    expect(() => migrateGapYaml(source, { ...plan, expectedStatus: 'closed' })).toThrow(
      'gap_migration_status_changed',
    );
    expect(() =>
      migrateGapYaml(source, { ...plan, edits: [{ ...plan.edits[0]!, before: 'wrong' }] }),
    ).toThrow('gap_migration_invalid_edit');
    expect(() =>
      migrateGapYaml(source, { ...plan, edits: [...plan.edits, ...plan.edits] }),
    ).toThrow('gap_migration_invalid_edit');
  });
  it('rejects numeric aliases and unsafe or zero identities without normalizing them', () => {
    for (const id of ['GAP-0', 'GAP-000', 'GAP-01', 'GAP-0001', 'GAP-9007199254740992'])
      expect(() => parseGapYaml(seed.replace('GAP-999', id))).toThrow('gap_invalid_id');
    expect(parseGapYaml(seed.replace('GAP-999', 'GAP-001')).id).toBe('GAP-001');
  });
  it('preserves supported historical branch ambiguity without singular or open authority', () => {
    const history = 'historical-branch-candidates: ["feat/original", "TBD"]\n';
    const historical = seed.replace('status: open', 'status: superseded') + history;
    expect(parseGapYaml(historical)['historical-branch-candidates']).toEqual([
      'feat/original',
      'TBD',
    ]);
    expect(() => parseGapYaml(seed + history)).toThrow('gap_historical_branch_candidates');
    expect(() => parseGapYaml(`${historical}branch: feat/selected\n`)).toThrow(
      'gap_historical_branch_candidates',
    );
    expect(() =>
      parseGapYaml(historical.replace('["feat/original", "TBD"]', '[false, "TBD"]')),
    ).toThrow('gap_historical_branch_candidates');
  });
  it('errors expose coded location without copying private malformed source', () => {
    expect(() =>
      parseGapYaml(`${seed}notes: credential-placeholder: malformed\n`, 'private.yml'),
    ).toThrow('private.yml:6:');
    try {
      parseGapYaml(`${seed}notes: credential-placeholder: malformed\n`, 'private.yml');
    } catch (error) {
      expect(String(error)).not.toContain('credential-placeholder');
    }
  });
});
