/**
 * Write equal-rank adapter generator output as part of manager materialize (GAP-406).
 *
 * - `claude-code` (default) → `.revealui/content/` (policy SSOT on disk)
 * - `cursor` → `.cursor/hooks.json` (vendor-native hooks only)
 * - `opencode` → `.opencode/{agents,commands}/`
 * - `grok` → `.grok/rules/` (preamble tier 1) + on-demand rule skills + commands + agents
 * - GAP-421 phase 2: all definition content also mirrored to `.claude/{rules,commands,agents,skills}/`
 *   so Claude Code loads the same body as content (no hand duals). Grok does
 *   not scan `.revealui/content/`; the grok generator is its load path.
 *
 * Vendor trees remain thin adapters; hardlines stay in package definitions +
 * manager content. Hooks/agents/commands that must live under vendor paths
 * still emit via this one materialize path so Cursor/OpenCode are not
 * "hooks-tree only" orphans outside the manager.
 *
 * Monorepo-only rules under `.claude/rules/` that are NOT definition ids
 * (e.g. git.md, coordination.md) are left alone.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadManager } from '../manager/materialize.js';
import { MANAGER_DIR } from '../manager/schema.js';
import { buildManifest } from './definitions/index.js';
import { getGenerator } from './generators/index.js';
import { DEFAULT_CONTENT_GENERATOR_ID, MANAGER_CONTENT_OUTPUT } from './generators/types.js';
import type { Manifest } from './schemas/manifest.js';

/**
 * Generators run by `manager materialize` for equal project-tree adapters.
 * Order: manager content first, then vendor-native surfaces.
 */
export const MANAGER_MATERIALIZE_GENERATORS: readonly string[] = [
  DEFAULT_CONTENT_GENERATOR_ID,
  'cursor',
  'opencode',
  'grok',
];

/** Content rules path prefix under the project (relative). */
const CONTENT_RULES_PREFIX = `${MANAGER_CONTENT_OUTPUT}/rules/`;

/**
 * Relative path for the Claude Code load surface for a definition rule id.
 * Not used for `00-revealui-manager.md` (adapter stub from materializeManager).
 */
export function claudeRulePathForDefinitionId(ruleId: string): string {
  return join('.claude', 'rules', `${ruleId}.md`);
}

export interface WriteManagerAdapterContentResult {
  byGenerator: Record<string, number>;
  total: number;
  paths: string[];
  /** Definition rules mirrored into `.claude/rules/` (GAP-421 phase 2). */
  claudeRuleMirrors: string[];
  /** All definition-backed content mirrored into Claude's native load paths. */
  claudeContentMirrors: string[];
}

/**
 * Generate + write files for each manager-materialize generator under projectRoot.
 * Also mirrors definition-backed content into `.claude/rules/` so Claude Code
 * cannot drift from definitions (ADR 2026-07-25 phase 2).
 */
export function writeManagerAdapterContent(
  projectRoot: string,
  options?: { generatorIds?: readonly string[]; manifest?: Manifest },
): WriteManagerAdapterContentResult {
  const generatorIds = options?.generatorIds ?? MANAGER_MATERIALIZE_GENERATORS;
  const manifest = options?.manifest ?? buildManifest();
  const managerContentOutput = join(MANAGER_DIR, loadManager(projectRoot).contentRoot);
  const byGenerator: Record<string, number> = {};
  const paths: string[] = [];
  const claudeRuleMirrors: string[] = [];
  const claudeContentMirrors: string[] = [];
  let total = 0;

  for (const id of generatorIds) {
    const generator = getGenerator(id);
    if (!generator) {
      throw new Error(
        `Unknown generator "${id}" during manager materialize. Available: check listGenerators()`,
      );
    }
    const files = generator.generateAll(manifest, { projectRoot });
    for (const file of files) {
      const relativePath =
        id === DEFAULT_CONTENT_GENERATOR_ID
          ? join(managerContentOutput, file.relativePath.slice(`${MANAGER_CONTENT_OUTPUT}/`.length))
          : file.relativePath;
      const absolutePath = join(projectRoot, relativePath);
      mkdirSync(dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, file.content, 'utf-8');
      paths.push(relativePath);

      // Same definition-generated content under Claude's native load paths.
      if (
        id === DEFAULT_CONTENT_GENERATOR_ID &&
        file.relativePath.startsWith(`${MANAGER_CONTENT_OUTPUT}/`)
      ) {
        const contentPath = file.relativePath.slice(`${MANAGER_CONTENT_OUTPUT}/`.length);
        const ruleFile = basename(file.relativePath);
        if (!ruleFile.endsWith('.md') || ruleFile.startsWith('00-')) {
          continue;
        }
        const claudeRel = join('.claude', contentPath);
        const claudeAbs = join(projectRoot, claudeRel);
        mkdirSync(dirname(claudeAbs), { recursive: true });
        writeFileSync(claudeAbs, file.content, 'utf-8');
        if (file.relativePath.startsWith(CONTENT_RULES_PREFIX)) {
          claudeRuleMirrors.push(claudeRel);
        }
        claudeContentMirrors.push(claudeRel);
        paths.push(claudeRel);
        total += 1;
      }
    }
    byGenerator[id] = files.length;
    total += files.length;
  }

  return { byGenerator, total, paths, claudeRuleMirrors, claudeContentMirrors };
}
