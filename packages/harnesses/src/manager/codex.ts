import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { buildManifest } from '../content/definitions/index.js';
import { resolveProjectContent } from '../content/generators/index.js';
import type { GeneratedFile } from '../content/generators/types.js';
import { alwaysOnRuleIds } from '../content/preamble-ids.js';
import type { Manifest } from '../content/schemas/manifest.js';
import { skillBundleFiles } from '../content/skill-bundles.js';
import { writeManagerAdapterContent } from '../content/write-manager-adapters.js';
import { atomicWriteSync } from '../workboard/file-lock.js';
import type { ManagerSetupPlan } from './materialize.js';
import {
  assertManagedDestination,
  canonicalRuleFiles,
  contentRootRelative,
  loadManager,
} from './paths.js';
import { prepareManagedPublication, withManagerLock } from './publication.js';
import { DeliveryIntentSchema, type ManagerConfig, RelativeManagerPathSchema } from './schema.js';

export const CODEX_POINTER_PATH = '.revealui/adapters/codex.md';
export const CODEX_FILES_PATH = '.revealui/adapters/codex-files.json';
const START = '<!-- revealui-codex:start -->';
const END = '<!-- revealui-codex:end -->';
const DISCOVERY = `${START}
## RevealUI project manager

For Codex sessions, read [.revealui/adapters/codex.md](.revealui/adapters/codex.md).
Shared project policy and skills use the manager's contentRoot under .revealui/.
${END}`;

function readOptional(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** Follow Codex's native project instruction precedence without replacing owner guidance. */
export function codexInstructionsPath(projectRoot: string): string {
  assertManagedDestination(projectRoot, 'AGENTS.override.md');
  return readOptional(join(projectRoot, 'AGENTS.override.md')).trim()
    ? 'AGENTS.override.md'
    : 'AGENTS.md';
}

export function hasCodexInstructions(projectRoot: string): boolean {
  return readOptional(join(projectRoot, codexInstructionsPath(projectRoot))).includes(DISCOVERY);
}

export function codexPointerText(
  projectRoot: string,
  manifest = buildManifest(),
  config = loadManager(projectRoot),
): string {
  const content = contentRootRelative(config);
  const required = alwaysOnRuleIds(manifest);
  const resolved = resolveProjectContent(manifest, { projectRoot, managerConfig: config });
  const packageIds = new Set(manifest.rules.map((rule) => rule.id));
  const projectRules = canonicalRuleFiles(projectRoot, content).filter(
    (file) => !packageIds.has(file.id) || resolved.projectRuleIds.has(file.id),
  );
  const requiredPaths = new Set([
    ...manifest.rules
      .filter((rule) => required.has(rule.id))
      .map((rule) => `${content}/rules/${rule.id}.md`),
    ...projectRules.map((file) => file.relativePath),
  ]);
  return `# RevealUI manager (Codex adapter)

Codex has equal authority with the other project adapters.

1. Read .revealui/manager.json for the project manager and tracker.path.
2. Before acting, read each required shared policy file listed below.
3. Discover generated skills under .agents/skills/. Edit canonical package definitions, then run revealui-harnesses manager materialize to refresh delivery files.
4. Use revealui-harnesses session adapter codex to inspect the session adapter.
5. Follow the same project authorization and security rules as every other adapter.

## Required shared policy

${[...requiredPaths].map((file) => `- ${file}`).join('\n')}

## Additional shared policy

Read applicable rules before work in their scope:

${manifest.rules
  .filter((rule) => !(required.has(rule.id) || resolved.projectRuleIds.has(rule.id)))
  .map((rule) => `- ${content}/rules/${rule.id}.md: ${rule.description}`)
  .join('\n')}

Shared skills and supporting resources are generated under ${content}/skills/ and delivered to the native .agents/skills/ surface.
Native discovery paths are fixed by Codex; manager contentRoot configures the shared source location.

The native entry point is AGENTS.md (or a non-empty AGENTS.override.md).
This adapter supplies project instructions and skills. Execution, session recovery,
shared memory, and lifecycle hooks require their separately verified runtime capabilities.
Keep credentials in the existing secret store.

Instruction discovery: https://learn.chatgpt.com/docs/agent-configuration/agents-md
`;
}

/** Native Codex metadata comes from the same definitions as manager content. */
export function codexSkillFiles(manifest: Manifest): GeneratedFile[] {
  return manifest.skills.flatMap((skill) => {
    const id = RelativeManagerPathSchema.parse(skill.id);
    if (id.includes('/')) throw new Error(`Skill id must be a single directory name: ${id}`);
    let body = skill.content;
    if (skill.skipFrontmatter && body.startsWith('---\n')) {
      const end = body.indexOf('\n---', 4);
      if (end === -1) throw new Error(`Malformed skill frontmatter: ${id}`);
      body = body.slice(end + 4).trimStart();
    }
    const directory = `.agents/skills/${id}`;
    const files: GeneratedFile[] = [
      {
        relativePath: `${directory}/SKILL.md`,
        content: `---\nname: ${id}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${body.trimEnd()}\n`,
      },
    ];
    if (skill.disableModelInvocation) {
      files.push({
        relativePath: `${directory}/agents/openai.yaml`,
        content: 'policy:\n  allow_implicit_invocation: false\n',
      });
    }
    for (const [path, content] of Object.entries(skill.references)) {
      RelativeManagerPathSchema.parse(path);
      if (path === 'SKILL.md' || path === 'agents/openai.yaml') {
        throw new Error(`Reserved skill resource path: ${id}/${path}`);
      }
      files.push({
        relativePath: `${directory}/${path}`,
        content: content.endsWith('\n') ? content : `${content}\n`,
      });
    }
    return files;
  });
}

const OwnedSkillPathSchema = RelativeManagerPathSchema.refine(
  (path) => path.startsWith('.agents/skills/') && path.split('/').length >= 4,
  'Expected a native skill path',
);
const CodexFilesSchema = z.object({
  version: z.literal(1),
  publication: DeliveryIntentSchema.optional(),
  files: z.record(OwnedSkillPathSchema, z.string().length(64)),
});
const ProfileFilesSchema = z.object({
  mode: z.literal('copy'),
  files: z.record(
    RelativeManagerPathSchema,
    z.object({ source: z.string().min(1), sha256: z.string().length(64) }),
  ),
});

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function ownedCodexFiles(projectRoot: string) {
  assertManagedDestination(projectRoot, CODEX_FILES_PATH);
  const text = readOptional(join(projectRoot, CODEX_FILES_PATH));
  return text
    ? CodexFilesSchema.parse(JSON.parse(text) as unknown)
    : { version: 1 as const, files: {} };
}

/** Catalog consumers must honor a selected adapter's unfinished publication. */
export function assertCodexPublicationComplete(projectRoot: string): void {
  if (ownedCodexFiles(projectRoot).publication)
    throw new Error('Codex delivery publication incomplete; catalog unavailable');
}

function fileKind(path: string): 'missing' | 'file' | 'link' | 'other' {
  try {
    const stat = lstatSync(path);
    return stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/** Preflight the whole native delivery before replacing any owner files. */
function deliveredSkillFiles(
  projectRoot: string,
  manifest: Manifest,
  bundles: GeneratedFile[],
  config = loadManager(projectRoot),
): GeneratedFile[] {
  const root = `${contentRootRelative(config)}/skills/`;
  return [
    ...codexSkillFiles(manifest),
    ...bundles.map((file) => ({
      relativePath: `.agents/skills/${file.relativePath.slice(root.length)}`,
      content: file.content,
    })),
  ];
}

export function prepareCodexSkills(
  projectRoot: string,
  manifest: Manifest,
  bundles: GeneratedFile[] = [],
  config: ManagerConfig = loadManager(projectRoot),
): { paths: string[]; publish: () => void } {
  const files = deliveredSkillFiles(projectRoot, manifest, bundles, config);
  const previous = ownedCodexFiles(projectRoot);
  const { generatedFiles: _generated, publication: _publication, ...binding } = config;
  const publish = prepareManagedPublication(
    projectRoot,
    files,
    previous.files,
    previous.publication,
    JSON.stringify(binding),
    (next, publication) => {
      const ledger = join(projectRoot, CODEX_FILES_PATH);
      mkdirSync(dirname(ledger), { recursive: true });
      atomicWriteSync(
        ledger,
        `${JSON.stringify({ version: 1, files: next, ...(publication ? { publication } : {}) }, null, 2)}\n`,
      );
    },
  );
  return { publish, paths: [...files.map((file) => file.relativePath), CODEX_FILES_PATH] };
}

export function materializeCodexSkills(
  projectRoot: string,
  manifest: Manifest,
  bundles: GeneratedFile[] = [],
): string[] {
  return withManagerLock(projectRoot, () => {
    const plan = prepareCodexSkills(projectRoot, manifest, bundles);
    plan.publish();
    return plan.paths;
  });
}

export function checkCodexDelivery(projectRoot: string, manifest = buildManifest()): string[] {
  const errors: string[] = [];
  try {
    assertManagedDestination(projectRoot, codexInstructionsPath(projectRoot));
    assertManagedDestination(projectRoot, CODEX_POINTER_PATH);
    if (!hasCodexInstructions(projectRoot))
      errors.push('missing or stale Codex project instruction pointer');
    if (
      readOptional(join(projectRoot, CODEX_POINTER_PATH)) !==
      codexPointerText(projectRoot, manifest)
    ) {
      errors.push(`missing or stale ${CODEX_POINTER_PATH}`);
    }
    const ledger = ownedCodexFiles(projectRoot);
    if (ledger.publication) errors.push('Codex delivery publication incomplete');
    const owned = ledger.files;
    const expected = deliveredSkillFiles(projectRoot, manifest, skillBundleFiles(projectRoot));
    for (const file of expected) {
      assertManagedDestination(projectRoot, file.relativePath);
      if (
        readOptional(join(projectRoot, file.relativePath)) !== file.content ||
        owned[file.relativePath] !== hash(file.content)
      ) {
        errors.push(`missing, stale, or unowned ${file.relativePath}`);
      }
    }
    const paths = new Set(expected.map((file) => file.relativePath));
    for (const path of Object.keys(owned)) {
      if (!paths.has(path)) errors.push(`retired Codex delivery still recorded: ${path}`);
    }
    const profileLedger = '.agents/.revcon-manifest.json';
    assertManagedDestination(projectRoot, profileLedger);
    const profileText = readOptional(join(projectRoot, profileLedger));
    if (profileText) {
      const profile = ProfileFilesSchema.parse(JSON.parse(profileText) as unknown);
      for (const [relativePath, entry] of Object.entries(profile.files)) {
        const path = `.agents/${relativePath}`;
        assertManagedDestination(projectRoot, path);
        if (path in owned) errors.push(`multiply owned Codex artifact: ${path}`);
        if (
          fileKind(join(projectRoot, path)) !== 'file' ||
          hash(readOptional(join(projectRoot, path))) !== entry.sha256
        ) {
          errors.push(`missing or modified profile delivery: ${path}`);
        }
      }
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return errors;
}

/** Materialize the policy adapter; execution/lifecycle adapters remain separate capabilities. */
export function codexPointerFiles(
  projectRoot: string,
  config = loadManager(projectRoot),
): ManagerSetupPlan {
  const guide = codexInstructionsPath(projectRoot);
  const guidePath = join(projectRoot, guide);
  assertManagedDestination(projectRoot, guide);
  assertManagedDestination(projectRoot, CODEX_POINTER_PATH);
  const previous = readOptional(guidePath);
  const start = previous.indexOf(START);
  const end = previous.indexOf(END);
  if (
    (start === -1) !== (end === -1) ||
    (start !== -1 &&
      (end < start ||
        previous.indexOf(START, start + START.length) !== -1 ||
        previous.indexOf(END, end + END.length) !== -1))
  ) {
    throw new Error(`Malformed RevealUI Codex block in ${guide}; owner guidance was left intact`);
  }
  const next =
    start === -1
      ? `${previous}${previous ? (previous.endsWith('\n') ? '\n' : '\n\n') : ''}${DISCOVERY}\n`
      : `${previous.slice(0, start)}${DISCOVERY}${previous.slice(end + END.length)}`;
  return {
    files: [
      {
        relativePath: CODEX_POINTER_PATH,
        content: codexPointerText(projectRoot, buildManifest(), config),
      },
      { relativePath: guide, content: next },
    ],
    merges: { [guide]: fileKind(guidePath) === 'missing' ? null : previous },
  };
}

export function materializeCodexPointer(projectRoot: string): string[] {
  return writeManagerAdapterContent(projectRoot, { generatorIds: [], setupAdapters: ['codex'] })
    .setupPaths;
}
