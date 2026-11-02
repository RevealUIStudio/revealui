/**
 * Write equal-rank adapter generator output as part of manager materialize (GAP-406).
 *
 * - `revealui` (default) → `.revealui/content/` (policy SSOT on disk)
 * - `cursor` → `.cursor/hooks.json` (vendor-native hooks only)
 * - `opencode` → `.opencode/{agents,commands}/`
 * - `grok` → `.grok/rules/` (preamble tier 1) + on-demand rule skills + commands + agents
 * - GAP-421 phase 2: definition rules also mirrored to `.claude/rules/<id>.md`
 *   so Claude Code loads the same body as content (no hand duals). Grok does
 *   not scan `.revealui/content/`; the grok generator is its load path.
 *
 * Vendor trees remain thin adapters; hardlines stay in package definitions +
 * manager content. Hooks/agents/commands that must live under vendor paths
 * still emit via this one materialize path so Cursor/OpenCode are not
 * "hooks-tree only" orphans outside the manager.
 *
 * Project-specific rules are authored in the configured manager content root.
 * Their vendor load surfaces are generated pointers, never independent policy.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { prepareCodexSkills } from '../manager/codex.js';
import { managerSetupFiles, writeManager } from '../manager/materialize.js';
import {
  assertManagedDestination,
  canonicalRuleFiles,
  contentRootRelative,
  loadClaudeOwnership,
  loadManager,
} from '../manager/paths.js';
import {
  type PublicationAdmission,
  prepareManagedPublication,
  withManagerLock,
} from '../manager/publication.js';
import { type ManagerConfig, ManagerSchema } from '../manager/schema.js';
import { buildManifest } from './definitions/index.js';
import { generateContent, resolveProjectContent } from './generators/index.js';
import { DEFAULT_CONTENT_GENERATOR_ID, type GeneratedFile } from './generators/types.js';
import type { Manifest } from './schemas/manifest.js';
import { skillBundleFiles } from './skill-bundles.js';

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

/**
 * Relative path for the Claude Code load surface for a definition rule id.
 * Not used for `00-revealui-manager.md` (adapter stub from materializeManager).
 */
export function claudeRulePathForDefinitionId(ruleId: string): string {
  return join('.claude', 'rules', `${ruleId}.md`);
}

/** Shared project rules remain canonical at their configured manager path. */
export function projectRulePointerText(canonicalPath: string): string {
  return `# Generated Claude adapter\n\nShared policy is maintained in \`${canonicalPath}\`.\nRead that canonical file; edit the \`.revealui\` source and regenerate adapters.\n`;
}

/** Plan pointers from canonical sources only; never ingest vendor rule bodies. */
export function projectRuleAdapters(
  projectRoot: string,
  contentRoot: string,
  definitionIds: ReadonlySet<string>,
): GeneratedFile[] {
  return canonicalRuleFiles(projectRoot, contentRoot)
    .filter((file) => !definitionIds.has(file.id))
    .map((file) => ({
      relativePath: claudeRulePathForDefinitionId(file.id),
      content: projectRulePointerText(file.relativePath),
    }));
}

/** One existing ledger records each file's actual owner; profile entries survive. */
function claudeOwnershipFile(
  projectRoot: string,
  mirrors: GeneratedFile[],
  contentRoot: string,
  definitionIds: ReadonlySet<string>,
): GeneratedFile {
  const relativePath = '.claude/.revcon-manifest.json';
  assertManagedDestination(projectRoot, relativePath);
  const ownership = loadClaudeOwnership(projectRoot);
  const entries = { ...ownership.files };
  for (const file of mirrors) {
    const rel = file.relativePath.slice('.claude/'.length);
    entries[rel] = {
      source: definitionIds.has(basename(file.relativePath, '.md'))
        ? `harnesses:${rel}`
        : join(contentRoot, 'rules', basename(file.relativePath)),
      sha256: createHash('sha256').update(file.content).digest('hex'),
    };
  }
  ownership.files = Object.fromEntries(
    Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)),
  );
  return { relativePath, content: `${JSON.stringify(ownership, null, 2)}\n` };
}

export interface WriteManagerAdapterContentResult {
  byGenerator: Record<string, number>;
  total: number;
  paths: string[];
  /** Definition rules mirrored into `.claude/rules/` (GAP-421 phase 2). */
  claudeRuleMirrors: string[];
  codexPaths: string[];
  setupPaths: string[];
}

export interface ManagerAdapterContentOptions {
  generatorIds?: readonly string[];
  manifest?: Manifest;
  revskillsRoot?: string;
  setupAdapters?: readonly string[];
  config?: ManagerConfig;
  /** Read-only source selection; publication still requires ownership or reviewed admission. */
  packageRuleIds?: readonly string[];
}

export interface ManagerAdapterContentPlan {
  config: ManagerConfig;
  manifest: Manifest;
  files: GeneratedFile[];
  bundleFiles: GeneratedFile[];
  merges: Record<string, string | null>;
  generatedFiles: ManagerConfig['generatedFiles'];
  sourceConfig: Omit<ManagerConfig, 'generatedFiles' | 'publication'>;
  sourceSha256: string;
  result: WriteManagerAdapterContentResult;
}

/**
 * Generate + write files for each manager-materialize generator under projectRoot.
 * Also mirrors definition-backed rule bodies into `.claude/rules/` so Claude Code
 * cannot drift from definitions (ADR 2026-07-25 phase 2).
 */
export function planManagerAdapterContent(
  projectRoot: string,
  options?: ManagerAdapterContentOptions,
): ManagerAdapterContentPlan {
  const current = loadManager(projectRoot);
  const config = ManagerSchema.parse({
    ...(options?.config ?? current),
    generatedFiles: current.generatedFiles,
    ...(current.publication ? { publication: current.publication } : { publication: undefined }),
  });
  const registered = new Set<string>(config.adapters.map((adapter) => adapter.id));
  const generatorIds =
    options?.generatorIds ??
    MANAGER_MATERIALIZE_GENERATORS.filter(
      (id) => id === DEFAULT_CONTENT_GENERATOR_ID || registered.has(id),
    );
  for (const id of generatorIds) {
    if (id !== DEFAULT_CONTENT_GENERATOR_ID && !registered.has(id)) {
      throw new Error(`Generator ${id} is not selected in manager.json`);
    }
  }
  const packageManifest = options?.manifest ?? buildManifest();
  const context = { projectRoot, managerConfig: config, packageRuleIds: options?.packageRuleIds };
  const resolved = resolveProjectContent(packageManifest, context);
  const manifest = resolved.manifest;
  const definitionIds = new Set(
    manifest.rules.filter((rule) => !resolved.projectRuleIds.has(rule.id)).map((rule) => rule.id),
  );
  const byGenerator: Record<string, number> = {};
  const paths: string[] = [];
  const claudeRuleMirrors: string[] = [];
  const contentRulesPrefix = `${contentRootRelative(config)}/rules/`;
  const bundleFiles = generatorIds.includes(DEFAULT_CONTENT_GENERATOR_ID)
    ? skillBundleFiles(projectRoot, config, options?.revskillsRoot)
    : [];
  const setupAdapters = options?.setupAdapters ?? [...registered];
  for (const id of setupAdapters)
    if (!registered.has(id)) throw new Error(`Adapter ${id} is not selected in manager.json`);
  const setup = managerSetupFiles(projectRoot, setupAdapters, config);
  const planned: GeneratedFile[] = [...setup.files];
  const setupPaths = setup.files.map((file) => file.relativePath);
  paths.push(...setupPaths);
  let total = setup.files.length;

  for (const id of generatorIds) {
    const files = generateContent(id, packageManifest, context);
    for (const file of files) {
      // Project canonical files are sources. Their generated package-name
      // counterparts supply other adapters, never write back over the source.
      if (
        file.relativePath.startsWith(contentRulesPrefix) &&
        resolved.projectRuleIds.has(basename(file.relativePath, '.md'))
      )
        continue;
      planned.push(file);
      paths.push(file.relativePath);

      // GAP-421 phase 2: same rule body under Claude's load path.
      if (
        id === DEFAULT_CONTENT_GENERATOR_ID &&
        registered.has('claude-code') &&
        file.relativePath.startsWith(contentRulesPrefix)
      ) {
        const ruleFile = basename(file.relativePath);
        if (!ruleFile.endsWith('.md') || ruleFile.startsWith('00-')) {
          continue;
        }
        const ruleId = ruleFile.slice(0, -'.md'.length);
        const claudeRel = claudeRulePathForDefinitionId(ruleId);
        planned.push({ relativePath: claudeRel, content: file.content });
        claudeRuleMirrors.push(claudeRel);
        paths.push(claudeRel);
        total += 1;
      }
    }
    const written = files.filter(
      (file) =>
        !(
          file.relativePath.startsWith(contentRulesPrefix) &&
          resolved.projectRuleIds.has(basename(file.relativePath, '.md'))
        ),
    ).length;
    byGenerator[id] = written;
    total += written;
  }

  if (generatorIds.includes(DEFAULT_CONTENT_GENERATOR_ID) && registered.has('claude-code')) {
    const pointers = projectRuleAdapters(projectRoot, contentRootRelative(config), definitionIds);
    planned.push(...pointers);
    for (const file of pointers) {
      claudeRuleMirrors.push(file.relativePath);
      paths.push(file.relativePath);
    }
    total += pointers.length;
  }

  const duplicate = bundleFiles.find((file) =>
    planned.some((existing) => existing.relativePath === file.relativePath),
  );
  if (duplicate)
    throw new Error(`Skill bundle collides with package content: ${duplicate.relativePath}`);
  planned.push(...bundleFiles);
  paths.push(...bundleFiles.map((file) => file.relativePath));
  total += bundleFiles.length;

  if (claudeRuleMirrors.length) {
    const mirrors = planned.filter((file) => claudeRuleMirrors.includes(file.relativePath));
    const ledger = claudeOwnershipFile(
      projectRoot,
      mirrors,
      contentRootRelative(config),
      definitionIds,
    );
    planned.push(ledger);
    setup.merges[ledger.relativePath] = (() => {
      try {
        return readFileSync(join(projectRoot, ledger.relativePath), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    })();
    paths.push(ledger.relativePath);
    total += 1;
  }
  const generatedFiles = { ...config.generatedFiles };
  for (const file of planned) {
    generatedFiles[file.relativePath] = {
      source: file.relativePath.startsWith(`${contentRootRelative(config)}/`)
        ? `harnesses:${file.relativePath.slice(contentRootRelative(config).length + 1)}`
        : `adapter:${file.relativePath}`,
      sha256: createHash('sha256').update(file.content).digest('hex'),
    };
  }
  const { generatedFiles: oldFiles, publication, ...sourceConfig } = config;
  // Claimed/generated destinations have their own previous/wanted checks. Every
  // preserved canonical source remains stable across review and interrupted retry.
  const destinations = new Set(planned.map((file) => file.relativePath));
  const canonicalInputs = canonicalRuleFiles(projectRoot, contentRootRelative(config))
    .filter((file) => !destinations.has(file.relativePath))
    .map((file) => [file.relativePath, createHash('sha256').update(file.content).digest('hex')]);
  // buildManifest timestamps each read; bind definitions, not the inspection time.
  const manifestSource = {
    version: packageManifest.version,
    rules: packageManifest.rules,
    commands: packageManifest.commands,
    agents: packageManifest.agents,
    skills: packageManifest.skills,
    preambles: packageManifest.preambles,
  };
  const sourceSha256 = createHash('sha256')
    .update(JSON.stringify([manifestSource, sourceConfig, canonicalInputs]))
    .digest('hex');
  return {
    config: { ...sourceConfig, generatedFiles: oldFiles, ...(publication ? { publication } : {}) },
    manifest,
    files: planned,
    bundleFiles,
    merges: setup.merges,
    generatedFiles,
    sourceConfig,
    sourceSha256,
    result: { byGenerator, total, paths, claudeRuleMirrors, codexPaths: [], setupPaths },
  };
}

function publishManagerAdapterContentPlan(
  projectRoot: string,
  plan: ManagerAdapterContentPlan,
  admission?: PublicationAdmission,
): WriteManagerAdapterContentResult {
  const { config, manifest, bundleFiles, generatedFiles, sourceConfig } = plan;
  const publish = prepareManagedPublication(
    projectRoot,
    plan.files,
    Object.fromEntries(
      Object.entries(config.generatedFiles).map(([path, entry]) => [path, entry.sha256]),
    ),
    config.publication,
    JSON.stringify(sourceConfig),
    (_files, pending) => {
      writeManager(projectRoot, {
        ...sourceConfig,
        generatedFiles,
        ...(pending ? { publication: pending } : {}),
      });
    },
    plan.merges,
    { sourceSha256: plan.sourceSha256, admission },
  );
  const codexPlan =
    Object.hasOwn(plan.result.byGenerator, DEFAULT_CONTENT_GENERATOR_ID) &&
    config.adapters.some((adapter) => adapter.id === 'codex')
      ? prepareCodexSkills(projectRoot, manifest, bundleFiles, config)
      : undefined;
  const codexPaths = codexPlan?.paths ?? [];
  publish(codexPlan?.publish);
  return {
    ...plan.result,
    paths: [...plan.result.paths, ...codexPaths],
    total: plan.result.total + codexPaths.length,
    codexPaths,
  };
}

/** Serialize cooperating materialization writers through the native manager owner. */
export function writeManagerAdapterContent(
  projectRoot: string,
  options?: ManagerAdapterContentOptions,
): WriteManagerAdapterContentResult {
  return withManagerLock(projectRoot, () =>
    publishManagerAdapterContentPlan(projectRoot, planManagerAdapterContent(projectRoot, options)),
  );
}

/** Internal transition controller entry; intentionally absent from public content exports. */
export function publishReviewedManagerTransition(
  projectRoot: string,
  plan: ManagerAdapterContentPlan,
  admission: PublicationAdmission,
): WriteManagerAdapterContentResult {
  return withManagerLock(projectRoot, () =>
    publishManagerAdapterContentPlan(projectRoot, plan, admission),
  );
}
