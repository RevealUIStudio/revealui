import { createHash } from 'node:crypto';
import { canonicalRuleFiles, contentRootRelative, loadManager } from '../../manager/paths.js';
import { resolveTemplate } from '../resolvers/index.js';
import type { ResolverContext } from '../resolvers/types.js';
import { hasRetiredFleetIdentity, type Manifest, ManifestSchema } from '../schemas/manifest.js';
import { CursorGenerator } from './cursor.js';
import { GrokGenerator, grokRulePathForDefinitionId } from './grok.js';
import { OpenCodeGenerator } from './opencode.js';
import { ManagerContentGenerator } from './revealui.js';
import type { ContentGenerator, GeneratedFile } from './types.js';
import { VSCodeGenerator } from './vscode.js';

export { CursorGenerator } from './cursor.js';
export {
  GROK_MANAGER_RULE_PATH,
  GROK_OUTPUT_DIR,
  GROK_SPAWN_MAP,
  GROK_SPAWN_MAP_PATH,
  GrokGenerator,
  grokAgentPath,
  grokCommandPath,
  grokOnDemandSkillPath,
  grokRulePathForDefinitionId,
} from './grok.js';
export { OpenCodeGenerator } from './opencode.js';
export { ManagerContentGenerator } from './revealui.js';
export type { ContentGenerator, DiffEntry, GeneratedFile } from './types.js';
export { DEFAULT_CONTENT_GENERATOR_ID, MANAGER_CONTENT_OUTPUT } from './types.js';
export { VSCodeGenerator } from './vscode.js';

const generators = new Map<string, ContentGenerator>();

/** Canonical project edits override package defaults across every renderer. */
export function resolveProjectContent(
  manifest: Manifest,
  ctx: ResolverContext,
): {
  manifest: Manifest;
  projectRuleIds: ReadonlySet<string>;
} {
  const parsed = ManifestSchema.parse(manifest);
  const config = ctx.managerConfig ?? loadManager(ctx.projectRoot);
  const canonical = new Map(
    canonicalRuleFiles(ctx.projectRoot, contentRootRelative(config)).map((file) => [file.id, file]),
  );
  const ownership = config.generatedFiles;
  const packageRules = new Set(ctx.packageRuleIds ?? []);
  for (const id of packageRules) {
    if (!(canonical.has(id) && parsed.rules.some((rule) => rule.id === id)))
      throw new Error(`Package rule transition requires an existing canonical definition: ${id}`);
  }
  const projectRuleIds = new Set<string>();
  const rules = parsed.rules.map((rule) => {
    const file = canonical.get(rule.id);
    if (!file) return rule;
    const owner = ownership[file.relativePath];
    const currentHash = createHash('sha256').update(file.content).digest('hex');
    if (
      owner &&
      (owner.source !== `harnesses:rules/${rule.id}.md` ||
        (owner.sha256 !== currentHash &&
          config.publication?.previous[file.relativePath] !== currentHash))
    ) {
      throw new Error(
        `Native content ownership conflict: ${file.relativePath}; preserve and reconcile the owner edit`,
      );
    }
    const packageOwned = owner !== undefined;
    if (packageOwned || packageRules.has(rule.id)) return rule;
    projectRuleIds.add(rule.id);
    return { ...rule, content: file.content };
  });
  return { manifest: { ...parsed, rules }, projectRuleIds };
}

/** Get a generator by ID. */
export function getGenerator(id: string): ContentGenerator | undefined {
  return generators.get(id);
}

/** Register a custom generator. */
export function registerGenerator(generator: ContentGenerator): void {
  generators.set(generator.id, generator);
}

/** List all registered generator IDs. */
export function listGenerators(): string[] {
  return [...generators.keys()];
}

/** One project-aware generation path for materialize, sync, diff, and validation. */
export function generateContent(
  generatorId: string,
  manifest: Manifest,
  ctx: ResolverContext,
): GeneratedFile[] {
  const generator = getGenerator(generatorId);
  if (!generator)
    throw new Error(
      `Unknown generator "${generatorId}". Available: ${listGenerators().join(', ')}`,
    );
  const resolved = resolveProjectContent(manifest, ctx);
  const preserved = new Map<string, string>();
  const opaque = new Map<string, string>();
  const contentRoot = contentRootRelative(ctx.managerConfig ?? loadManager(ctx.projectRoot));
  const rules = resolved.manifest.rules.map((rule) => {
    if (!resolved.projectRuleIds.has(rule.id)) return rule;
    preserved.set(`${contentRoot}/rules/${rule.id}.md`, rule.content);
    preserved.set(grokRulePathForDefinitionId(rule.id), rule.content);
    // Project policy is literal source, not a package template. Expand its
    // opaque marker only after the existing renderer/resolver has finished.
    const marker = `PROJECT_CANONICAL_RULE_${createHash('sha256').update(rule.id).update('\0').update(rule.content).digest('hex')}`;
    opaque.set(marker, rule.content);
    return { ...rule, content: marker };
  });
  const files = generator.generateAll({ ...resolved.manifest, rules }, ctx).map((file) => {
    let content = resolveTemplate(file.content, ctx);
    for (const [marker, body] of opaque) content = content.replaceAll(marker, () => body);
    return { ...file, content: preserved.get(file.relativePath) ?? content };
  });
  if (hasRetiredFleetIdentity(files)) {
    throw new Error('Generated fleet content must use revealfleet and REVEALFLEET.');
  }
  return files;
}

// Built-in generators, registered eagerly so `generateContent()` /
// `diffContent()` (content/index.ts) work out of the box for any importer
// of this module -- no manual registration call required.
registerGenerator(new OpenCodeGenerator());
registerGenerator(new CursorGenerator());
registerGenerator(new VSCodeGenerator());
registerGenerator(new ManagerContentGenerator());
registerGenerator(new GrokGenerator());
