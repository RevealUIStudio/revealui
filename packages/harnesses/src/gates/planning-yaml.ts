import { createHash } from 'node:crypto';
import { Document, isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument } from 'yaml';

export type PlanningValue = string | boolean | number | null | PlanningValue[] | PlanningRecord;
export interface PlanningRecord {
  [key: string]: PlanningValue;
}
export interface GapRecord extends PlanningRecord {
  id: string;
  name: string;
  status: string;
  priority: string;
  owner: string;
}
export const PLANNING_YAML_LIMITS = Object.freeze({ bytes: 1024 * 1024, depth: 32, nodes: 100000 });
export class PlanningYamlError extends Error {
  constructor(
    readonly code: string,
    readonly path: string,
    readonly line = 1,
  ) {
    super(`${path}:${line}: ${code}`);
    this.name = 'PlanningYamlError';
  }
}
const gapId = (id: string) => {
  if (
    !id.startsWith('GAP-') ||
    id.length < 7 ||
    ![...id.slice(4)].every((c) => c >= '0' && c <= '9')
  )
    return false;
  const value = Number(id.slice(4));
  return Number.isSafeInteger(value) && value > 0 && id === `GAP-${String(value).padStart(3, '0')}`;
};
const options = () => ({
  version: '1.2' as const,
  uniqueKeys: true,
  stringKeys: true,
  prettyErrors: false,
  lineCounter: new LineCounter(),
  keepSourceTokens: true,
});

function decode(text: string, path: string) {
  if (typeof text !== 'string') throw new PlanningYamlError('planning_yaml_source_type', path);
  if (Buffer.byteLength(text) > PLANNING_YAML_LIMITS.bytes)
    throw new PlanningYamlError('planning_yaml_bytes', path);
  const config = options();
  let document: ReturnType<typeof parseDocument>;
  try {
    document = parseDocument(text, config);
  } catch {
    throw new PlanningYamlError('planning_yaml_parse_limit', path);
  }
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem)
    throw new PlanningYamlError(
      `planning_yaml_${problem.code.toLowerCase()}`,
      path,
      config.lineCounter.linePos(problem.pos[0]).line,
    );
  if (document.directives?.yaml.version !== '1.2')
    throw new PlanningYamlError('planning_yaml_version', path);
  let count = 0;
  const walk = (node: unknown, depth: number): PlanningValue => {
    if (++count > PLANNING_YAML_LIMITS.nodes || depth > PLANNING_YAML_LIMITS.depth)
      throw new PlanningYamlError('planning_yaml_structure_limit', path);
    if (node === null) return null;
    if (isAlias(node)) throw new PlanningYamlError('planning_yaml_alias', path);
    if (isScalar(node)) {
      const value: unknown = node.value;
      if (node.anchor || node.tag) throw new PlanningYamlError('planning_yaml_tag_anchor', path);
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
      if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value))
      )
        return value;
      throw new PlanningYamlError('planning_yaml_scalar', path);
    }
    if (isSeq(node)) {
      if (node.anchor || node.tag) throw new PlanningYamlError('planning_yaml_tag_anchor', path);
      return node.items.map((item) => walk(item, depth + 1));
    }
    if (isMap(node)) {
      if (node.anchor || node.tag) throw new PlanningYamlError('planning_yaml_tag_anchor', path);
      const entries: [string, PlanningValue][] = [];
      for (const pair of node.items) {
        if (
          !isScalar(pair.key) ||
          typeof pair.key.value !== 'string' ||
          pair.key.anchor ||
          pair.key.tag ||
          ['<<', '__proto__', 'constructor', 'prototype'].includes(pair.key.value)
        )
          throw new PlanningYamlError('planning_yaml_key', path);
        entries.push([pair.key.value, walk(pair.value, depth + 1)]);
      }
      return Object.fromEntries(entries);
    }
    throw new PlanningYamlError('planning_yaml_node', path);
  };
  const value = walk(document.contents, 0);
  if (!value || Array.isArray(value) || typeof value !== 'object')
    throw new PlanningYamlError('planning_yaml_mapping_required', path);
  return { document, value };
}
export function parsePlanningYaml(text: string, path = '<planning>'): PlanningRecord {
  return decode(text, path).value;
}
export function parseGapYaml(text: string, path = '<gap>', expectedId?: string): GapRecord {
  const record = parsePlanningYaml(text, path);
  const { id, name, status, priority, owner } = record;
  if (typeof id !== 'string' || !gapId(id) || (expectedId !== undefined && id !== expectedId))
    throw new PlanningYamlError('gap_invalid_id', path);
  if (typeof name !== 'string' || !name.trim() || typeof status !== 'string' || !status.trim())
    throw new PlanningYamlError('gap_required_fields', path);
  if (!['open', 'closed', 'cancelled', 'superseded'].includes(status))
    throw new PlanningYamlError('gap_invalid_status', path);
  if (
    typeof priority !== 'string' ||
    !priority.trim() ||
    typeof owner !== 'string' ||
    !owner.trim()
  )
    throw new PlanningYamlError('gap_required_fields', path);
  for (const key of ['closed-date', 'created-date', 'last-updated']) {
    const value = record[key];
    if (
      value !== undefined &&
      (typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) ||
        new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)
    )
      throw new PlanningYamlError('gap_invalid_date', path);
  }
  if (
    record['agent-free-surface'] !== undefined &&
    typeof record['agent-free-surface'] !== 'boolean'
  )
    throw new PlanningYamlError('gap_free_surface_boolean', path);
  if (record['agent-disposition'] !== undefined && typeof record['agent-disposition'] !== 'string')
    throw new PlanningYamlError('gap_disposition_string', path);
  const history = record['historical-branch-candidates'];
  if (
    history !== undefined &&
    (status === 'open' ||
      record.branch !== undefined ||
      !Array.isArray(history) ||
      history.length < 2 ||
      history.some((value) => typeof value !== 'string' || !value.trim()))
  )
    throw new PlanningYamlError('gap_historical_branch_candidates', path);
  return { ...record, id, name, status, priority, owner };
}
/** Standard AST serializer, preserving comments and unknown fields when updating existing source. */
export function serializeGapYaml(record: GapRecord, source?: string, path = '<gap>'): string {
  try {
    const document =
      source === undefined ? new Document(record, options()) : decode(source, path).document;
    if (source !== undefined) {
      const previous = parseGapYaml(source, path);
      if (previous.id !== record.id) throw new PlanningYamlError('gap_identity_immutable', path);
      for (const key of Object.keys(previous)) if (!(key in record)) document.delete(key);
      for (const [key, value] of Object.entries(record))
        if (JSON.stringify(previous[key]) !== JSON.stringify(value)) document.set(key, value);
    }
    const output = document.toString({
      lineWidth: 0,
      defaultStringType: 'QUOTE_DOUBLE',
      defaultKeyType: 'PLAIN',
    });
    parseGapYaml(output, path, record.id);
    return output;
  } catch (error) {
    if (error instanceof PlanningYamlError) throw error;
    throw new PlanningYamlError('planning_yaml_serialize_failed', path);
  }
}

export interface GapYamlMigration {
  sourceSha256: string;
  expectedId: string;
  expectedStatus: 'open' | 'closed' | 'cancelled' | 'superseded';
  edits: { start: number; end: number; before: string; after: string; reason: string }[];
}
/** Apply reviewed, source-pinned grammar edits. Parsing and serialization remain canonical. */
export function migrateGapYaml(source: string, plan: GapYamlMigration, path = '<gap>') {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  if (hash(source) !== plan.sourceSha256)
    throw new PlanningYamlError('gap_migration_stale_source', path);
  let cursor = 0;
  let output = '';
  const changes = [];
  for (const edit of plan.edits) {
    if (
      !(Number.isSafeInteger(edit.start) && Number.isSafeInteger(edit.end)) ||
      edit.start < cursor ||
      edit.end < edit.start ||
      edit.end > source.length ||
      source.slice(edit.start, edit.end) !== edit.before ||
      !edit.reason.trim()
    )
      throw new PlanningYamlError('gap_migration_invalid_edit', path);
    output += source.slice(cursor, edit.start) + edit.after;
    cursor = edit.end;
    changes.push({
      start: edit.start,
      end: edit.end,
      reason: edit.reason,
      beforeSha256: hash(edit.before),
      afterSha256: hash(edit.after),
    });
  }
  output += source.slice(cursor);
  const record = parseGapYaml(output, path, plan.expectedId);
  if (record.status !== plan.expectedStatus)
    throw new PlanningYamlError('gap_migration_status_changed', path);
  // A second normal serialization/parse proves supported roundtrip semantics without silently rewriting source.
  const roundtrip = parseGapYaml(serializeGapYaml(record), path, plan.expectedId);
  if (JSON.stringify(roundtrip) !== JSON.stringify(record))
    throw new PlanningYamlError('gap_migration_roundtrip', path);
  return {
    output,
    record,
    evidence: { sourceSha256: plan.sourceSha256, outputSha256: hash(output), changes },
  };
}
