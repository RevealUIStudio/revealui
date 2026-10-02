/**
 * Rules Lockstep Gate
 *
 * First-party definitions own generated manager content and configured vendor
 * projections. checkManager verifies those against the canonical definitions.
 * RevCon owns remaining tracked Claude rules, agents, skills and commands: its copy
 * manifest hashes remain authoritative for those project-specific files.
 * File existence alone never grants definition ownership.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Erased types describe the owning exports; runtime always uses built modules
// through the existing optional-package resolver, never source imports.
type ContentModule = typeof import('../../packages/harnesses/src/content/index.js');
type ManagerModule = typeof import('../../packages/harnesses/src/manager/index.js');
const require = createRequire(import.meta.url);
const resolver = require('./manager-resolver.cjs') as {
  resolveContentModule: () => ContentModule | null;
  resolveManagerModule: () => ManagerModule | null;
};
const contentModule = resolver.resolveContentModule();
const managerModule = resolver.resolveManagerModule();
if (contentModule === null || managerModule === null) {
  throw new Error(
    'Rules lockstep requires built @revealui/harnesses content and manager modules; run the maintained quality dependency build prerequisite.',
  );
}
const { buildManifest, ClaudeCodeGenerator } = contentModule;
const { checkManager, loadManager, managerPath } = managerModule;

const ROOT = path.resolve(import.meta.dirname, '../..');
export const MANIFEST_REL = path.posix.join('.claude', '.revcon-manifest.json');
export const MATERIALIZED_DIRS = [
  '.claude/rules',
  '.claude/agents',
  '.claude/skills',
  '.claude/commands',
];
const MATERIALIZE_CMD = 'pnpm exec revealui-harnesses manager materialize';
const REAPPLY_CMD =
  'bash ~/revealfleet/revcon/link.sh --target ~/revealfleet/revealui --profile revealfleet --profile revealui --editor claude --mode copy';

export interface ManifestEntry {
  source: string;
  sha256: string;
}

export interface Manifest {
  mode: string;
  editor: string;
  profiles: string[];
  files: Record<string, ManifestEntry>;
}

export function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function loadManifest(root: string): Manifest | null {
  const manifestPath = path.join(root, MANIFEST_REL);
  if (!fs.existsSync(manifestPath)) return null;
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`${manifestPath} is not a JSON object`);
  }
  return parsed as Manifest;
}

/** Legacy export: IDs come from canonical definitions, never disk discovery. */
export function definitionRuleIdsFromContent(_root: string): Set<string> {
  return new Set(buildManifest().rules.map((rule) => rule.id));
}

/** Legacy rule-only predicate; callers cannot authorize arbitrary IDs. */
export function isDefinitionClaudeRule(rel: string, definitionIds: Set<string>): boolean {
  const canonicalIds = new Set(buildManifest().rules.map((rule) => rule.id));
  const prefix = '.claude/rules/';
  if (!(rel.startsWith(prefix) && rel.endsWith('.md'))) return false;
  const id = rel.slice(prefix.length, -'.md'.length);
  return definitionIds.has(id) && canonicalIds.has(id);
}

/** Supported configured Claude projections, derived from the owning generator. */
function definitionClaudePaths(root: string): Set<string> {
  const config = loadManager(root);
  if (!config.adapters.some((adapter) => adapter.id === 'claude-code')) return new Set();
  return new Set(
    new ClaudeCodeGenerator()
      .generateAll(buildManifest(), { projectRoot: root })
      .map((file) => file.relativePath),
  );
}

function gitTrackedMaterializedFiles(root: string): string[] {
  const out = execFileSync('git', ['ls-files', '--', ...MATERIALIZED_DIRS], {
    cwd: root,
    encoding: 'utf8',
  });
  return out.split('\n').filter((line) => line.length > 0);
}

/** Verify canonical ownership and the remaining RevCon copy manifest. */
export function verifyLockstep(
  root: string,
  manifest: Manifest | null,
  trackedFiles: string[],
  _definitionIds?: Set<string>,
): string[] {
  const problems: string[] = [];
  // The legacy injected ID set cannot override canonical ownership.
  const definitionPaths = definitionClaudePaths(root);
  const manifestFiles = manifest?.files;
  if (
    manifest !== null &&
    (manifest.mode !== 'copy' || typeof manifestFiles !== 'object' || manifestFiles === null)
  )
    return [`${MANIFEST_REL} is malformed (expected mode "copy" with a files map)`];

  const revconTracked = trackedFiles.filter((rel) => !definitionPaths.has(rel));
  if (
    fs.existsSync(managerPath(root)) ||
    manifest === null ||
    trackedFiles.some((rel) => definitionPaths.has(rel)) ||
    Object.keys(manifestFiles ?? {}).some((rel) =>
      definitionPaths.has(path.posix.join('.claude', rel)),
    )
  ) {
    problems.push(...checkManager(root).errors);
  }
  // A matching body reached through a symlink is not a materialized copy.
  // Check tracked canonical projections even when no RevCon manifest exists.
  for (const tracked of trackedFiles.filter((rel) => definitionPaths.has(rel))) {
    const abs = path.join(root, tracked);
    if (fs.existsSync(abs) && fs.lstatSync(abs).isSymbolicLink()) {
      problems.push(`${tracked} - still a symlink; run: ${MATERIALIZE_CMD}`);
    }
  }
  if (manifest === null) {
    if (revconTracked.length > 0) {
      problems.push(
        `missing ${MANIFEST_REL} for RevCon-owned tracked files: ${revconTracked.join(', ')}`,
      );
    }
    return problems;
  }

  const manifestRels = new Set<string>();
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const fileRel = path.posix.join('.claude', rel);
    manifestRels.add(fileRel);
    const abs = path.join(root, fileRel);
    if (!fs.existsSync(abs)) {
      if (!definitionPaths.has(fileRel)) {
        problems.push(`${fileRel} - missing on disk (manifest source: ${entry.source})`);
      }
      continue;
    }
    if (fs.lstatSync(abs).isSymbolicLink()) {
      if (definitionPaths.has(fileRel) && trackedFiles.includes(fileRel)) continue;
      problems.push(`${fileRel} - still a symlink; re-materialize with the owning maintained tool`);
      continue;
    }
    // checkManager has already checked canonical expected bodies and projections.
    if (definitionPaths.has(fileRel)) continue;
    if (sha256OfFile(abs) !== entry.sha256) {
      problems.push(
        `${fileRel} - content differs from the manifest (locally edited?). ` +
          `Edit the revcon profile (${entry.source}) instead, then re-run link.sh --mode copy.`,
      );
    }
  }
  for (const tracked of trackedFiles) {
    if (definitionPaths.has(tracked)) continue;
    if (manifestRels.has(tracked)) continue;
    problems.push(
      `${tracked} - tracked but not in the manifest (hand-added?). ` +
        'Add it to the revcon profile and re-run link.sh --mode copy, or untrack it.',
    );
  }
  return problems;
}

export function main(): number {
  const manifest = loadManifest(ROOT);
  const tracked = gitTrackedMaterializedFiles(ROOT);
  const problems = verifyLockstep(ROOT, manifest, tracked);
  // Production admission always starts with the native manager, even for
  // legacy RevCon-only surfaces accepted by the injected verification core.
  if (
    !fs.existsSync(managerPath(ROOT)) &&
    manifest !== null &&
    !problems.some((problem) => problem.includes('missing .revealui/manager.json'))
  ) {
    problems.push(...checkManager(ROOT).errors);
  }

  if (problems.length > 0) {
    console.error(`✗ ${problems.length} rules-lockstep violation(s):`);
    for (const p of problems) {
      console.error(`  ${p}`);
    }
    console.error('');
    console.error(`  Revcon-owned: ${REAPPLY_CMD}`);
    console.error(`  Definition-owned: ${MATERIALIZE_CMD}`);
    return 1;
  }

  const count = Object.keys(manifest?.files ?? {}).length;
  console.log(
    `✓ rules lockstep: ${count} revcon-manifest file(s) (profiles: ${manifest?.profiles.join(', ') ?? 'none'}); ` +
      `canonical manager/projections verified; no strays`,
  );
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
