/**
 * GAP-293 Phase B — read-only skill catalog.
 *
 * Lists package definitions and delivered native manager skills. Never executes
 * SKILL.md. RevDev consumes this list; it does not own a second pack.
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assertCodexPublicationComplete } from '../manager/codex.js';
import { assertManagedDestination, contentRootRelative, loadManager } from '../manager/paths.js';
import { buildManifest } from './definitions/index.js';
import { MANAGER_CONTENT_OUTPUT } from './generators/types.js';
import { skillBundleFiles } from './skill-bundles.js';

export type SkillCatalogSource = 'content' | 'definitions';

export interface SkillCatalogEntry {
  id: string;
  name: string;
  description: string;
  path: string;
  source: SkillCatalogSource;
}

export interface ListSkillCatalogOptions {
  projectRoot?: string;
  includeDefinitions?: boolean;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === 'ENOENT'
  );
}

function unquote(raw: string): string {
  if (raw.length >= 2) {
    const a = raw[0];
    const b = raw[raw.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

/** Line-oriented YAML frontmatter skim. No authored regex. */
export function skimSkillFrontmatter(text: string): {
  name: string;
  description: string;
  allowedTools: string[];
} {
  const lines = text.split('\n');
  let inFm = false;
  let name = '';
  let description = '';
  let allowedToolsRaw = '';
  for (const line of lines) {
    if (line === '---') {
      if (!inFm) {
        inFm = true;
        continue;
      }
      break;
    }
    if (!inFm) break;
    if (line.startsWith('name:')) name = unquote(line.slice(5).trim());
    else if (line.startsWith('description:')) description = unquote(line.slice(12).trim());
    else if (line.startsWith('allowed-tools:')) allowedToolsRaw = unquote(line.slice(14).trim());
  }
  const allowedTools = allowedToolsRaw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return { name, description, allowedTools };
}

function readSkillFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

function listSkillDir(
  skillsDir: string,
  source: SkillCatalogSource,
  projectRoot: string,
): SkillCatalogEntry[] {
  assertManagedDestination(projectRoot, relative(projectRoot, skillsDir));
  let names: string[];
  try {
    names = readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out: SkillCatalogEntry[] = [];
  for (const id of names) {
    const path = join(skillsDir, id, 'SKILL.md');
    assertManagedDestination(projectRoot, relative(projectRoot, path));
    const text = readSkillFile(path);
    if (text !== null && !lstatSync(path).isFile())
      throw new Error(`Invalid native skill file: ${id}`);
    if (text === null) continue;
    const fields = skimSkillFrontmatter(text);
    out.push({
      id,
      name: fields.name || id,
      description: fields.description,
      path,
      source,
    });
  }
  return out;
}

/**
 * Native catalog. Disk content wins over definitions for the
 * same id so a materialized project tree is what RevDev reports first.
 */
export function listSkillCatalog(options: ListSkillCatalogOptions = {}): SkillCatalogEntry[] {
  if ('revskillsRoot' in options)
    throw new Error(
      'RevSkills source is build-time only; materialize pinned manager skill bundles',
    );
  const contentRoot = options.projectRoot
    ? contentRootRelative(loadManager(options.projectRoot))
    : MANAGER_CONTENT_OUTPUT;
  if (options.projectRoot) {
    const config = loadManager(options.projectRoot);
    if (config.publication) throw new Error('Manager publication incomplete; catalog unavailable');
    if (config.adapters.some((adapter) => adapter.id === 'codex'))
      assertCodexPublicationComplete(options.projectRoot);
    skillBundleFiles(options.projectRoot);
  }
  const includeDefinitions = options.includeDefinitions !== false;
  const byId = new Map<string, SkillCatalogEntry>();

  if (includeDefinitions) {
    for (const skill of buildManifest().skills) {
      byId.set(skill.id, {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        path: `${contentRoot}/skills/${skill.id}/SKILL.md`,
        source: 'definitions',
      });
    }
  }

  if (options.projectRoot) {
    const contentDir = join(options.projectRoot, contentRoot, 'skills');
    for (const entry of listSkillDir(contentDir, 'content', options.projectRoot)) {
      byId.set(entry.id, entry);
    }
  }

  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
