/** Reviewed native source transitions use the existing materialization publication owner. */
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { buildManifest } from '../content/definitions/index.js';
import type { Manifest } from '../content/schemas/manifest.js';
import {
  planManagerAdapterContent,
  publishReviewedManagerTransition,
} from '../content/write-manager-adapters.js';
import { managerConfigText } from './materialize.js';
import {
  assertManagedDestination,
  assertNoForeignNativeOwnership,
  canonicalRuleFiles,
  contentRootRelative,
  managerPath,
  managerRootIdentity,
  readManagerTextFile,
} from './paths.js';
import { publicationPlanSha256, withManagerLock } from './publication.js';
import {
  MANAGER_MAX_CANONICAL_BYTES,
  MANAGER_MAX_ENTRIES,
  MANAGER_MAX_FILE_BYTES,
  MANAGER_MAX_PLAN_BYTES,
  ManagerSchema,
  type ManagerTransitionPlan,
  ManagerTransitionPlanSchema,
  type ManagerTransitionRequest,
  ManagerTransitionRequestSchema,
} from './schema.js';

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function snapshot(root: string, path: string): { sha256: string; text: string } | null {
  assertManagedDestination(root, path);
  try {
    const text = readManagerTextFile(join(root, path));
    return { sha256: sha256(text), text };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Validation must not silently discard an owner's unsupported configuration fields. */
function rejectDiscardedFields(before: unknown, parsed: unknown, path = 'manager'): void {
  if (before === null || typeof before !== 'object') return;
  for (const [key, value] of Object.entries(before)) {
    if (parsed === null || typeof parsed !== 'object' || !Object.hasOwn(parsed, key))
      throw new Error(`Unsupported configuration field must be reconciled: ${path}.${key}`);
    rejectDiscardedFields(value, Reflect.get(parsed, key), `${path}.${key}`);
  }
}

interface TransitionBuildOptions {
  /** Test/distribution source input, never persisted as a checkout path. */
  manifest?: Manifest;
  revskillsRoot?: string;
}

function planTransitionLocked(
  projectRoot: string,
  request: ManagerTransitionRequest,
  options: TransitionBuildOptions,
) {
  const root = resolve(projectRoot);
  assertNoForeignNativeOwnership(root);
  const managerBefore = snapshot(root, '.revealui/manager.json');
  if (!managerBefore) throw new Error('Ownership transition requires an existing manager.json');
  const raw: unknown = JSON.parse(managerBefore.text);
  const current = ManagerSchema.parse(raw);
  rejectDiscardedFields(raw, current);
  if (current.publication)
    throw new Error('Complete the pending manager publication before a transition');
  if (current.contentPackage !== '@revealui/harnesses')
    throw new Error('Ownership transition requires the declared @revealui/harnesses source');
  const parsed = ManagerTransitionRequestSchema.parse(request);
  const normalized = { ...parsed, claimPaths: [...parsed.claimPaths].sort() };
  const config = ManagerSchema.parse({
    ...current,
    adapters: parsed.adapters.map((id) => ({ id, projectTree: null, rank: 'equal' })),
  });
  const rulesPath = `${contentRootRelative(config)}/rules`;
  const packageRuleIds = normalized.claimPaths
    .filter((path) => dirname(path) === rulesPath && path.endsWith('.md'))
    .map((path) => basename(path, '.md'));
  const buildOptions = {
    config,
    manifest: options.manifest ?? buildManifest(),
    revskillsRoot: options.revskillsRoot,
    packageRuleIds,
  };
  const materialization = planManagerAdapterContent(root, buildOptions);
  if (materialization.files.length > MANAGER_MAX_ENTRIES)
    throw new Error('Transition output exceeds entry limit');
  let outputBytes = 0;
  let previousBytes = 0;
  if (Object.keys(materialization.merges).length > 0)
    throw new Error('Native ownership transition cannot enroll a separate merge writer');
  const files = materialization.files
    .map((file) => {
      const size = Buffer.byteLength(file.content);
      outputBytes += size;
      if (size > MANAGER_MAX_FILE_BYTES || outputBytes > MANAGER_MAX_CANONICAL_BYTES)
        throw new Error('Transition output exceeds byte limit');
      const before = snapshot(root, file.relativePath);
      previousBytes += Buffer.byteLength(before?.text ?? '');
      if (previousBytes > MANAGER_MAX_CANONICAL_BYTES)
        throw new Error('Transition previous output exceeds total byte limit');
      const owner = current.generatedFiles[file.relativePath];
      if (owner && owner.sha256 !== before?.sha256)
        throw new Error(`Transition cannot override an owned edit: ${file.relativePath}`);
      const generated = materialization.generatedFiles[file.relativePath];
      if (!generated) throw new Error(`Missing planned ownership: ${file.relativePath}`);
      return {
        relativePath: file.relativePath,
        source: generated.source,
        before,
        after: { sha256: sha256(file.content), text: file.content },
      };
    })
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const destinations = new Map(files.map((file) => [file.relativePath, file]));
  if (destinations.size !== files.length) throw new Error('Duplicate transition destination');
  for (const path of normalized.claimPaths) {
    if (!destinations.get(path)?.before || Object.hasOwn(current.generatedFiles, path))
      throw new Error(`Claim requires an existing unowned planned destination: ${path}`);
  }
  const claims = new Set(normalized.claimPaths);
  const unclaimedPaths = files
    .filter(
      (file) =>
        file.before &&
        !Object.hasOwn(current.generatedFiles, file.relativePath) &&
        !claims.has(file.relativePath),
    )
    .map((file) => file.relativePath);
  const inputs = canonicalRuleFiles(root, contentRootRelative(config)).map((file) => {
    const input = snapshot(root, file.relativePath);
    if (!input) throw new Error(`Canonical transition source disappeared: ${file.relativePath}`);
    return { relativePath: file.relativePath, ...input };
  });
  const afterText = managerConfigText({
    ...materialization.sourceConfig,
    generatedFiles: materialization.generatedFiles,
  });
  const plan = ManagerTransitionPlanSchema.parse({
    version: 1,
    projectRoot: root,
    rootIdentity: managerRootIdentity(root),
    request: normalized,
    managerBefore,
    managerAfter: { sha256: sha256(afterText), text: afterText },
    sourceSha256: materialization.sourceSha256,
    publicationSha256: publicationPlanSha256(
      JSON.stringify(materialization.sourceConfig),
      materialization.files,
    ),
    inputs,
    files,
    unclaimedPaths,
    retainedOwnedPaths: Object.keys(current.generatedFiles)
      .filter((path) => !destinations.has(path))
      .sort(),
  });
  return { plan, materialization };
}

/** Preview does not publish content or configuration; it uses the existing coordination lock. */
export function planManagerTransition(
  projectRoot: string,
  request: ManagerTransitionRequest,
  options: TransitionBuildOptions = {},
): ManagerTransitionPlan {
  return withManagerLock(
    projectRoot,
    () => planTransitionLocked(projectRoot, request, options).plan,
  );
}

/** Review digest is supplied separately to apply; a plan file cannot approve itself. */
export function managerTransitionSha256(plan: unknown): string {
  return sha256(JSON.stringify(ManagerTransitionPlanSchema.parse(plan)));
}

/** CLI and API readers share the same byte bound before parsing a review artifact. */
export function loadManagerTransitionPlan(path: string): ManagerTransitionPlan {
  return ManagerTransitionPlanSchema.parse(
    JSON.parse(readManagerTextFile(path, MANAGER_MAX_PLAN_BYTES)),
  );
}

export function applyManagerTransition(
  projectRoot: string,
  reviewedPlan: unknown,
  reviewedSha256: string,
  options: TransitionBuildOptions = {},
): { managerPath: string; reviewedSha256: string; paths: string[] } {
  return withManagerLock(projectRoot, () => {
    const approved = ManagerTransitionPlanSchema.parse(reviewedPlan);
    if (
      approved.projectRoot !== resolve(projectRoot) ||
      managerTransitionSha256(approved) !== reviewedSha256
    )
      throw new Error('Transition review digest or project does not match');
    const { plan, materialization } = planTransitionLocked(projectRoot, approved.request, options);
    if (managerTransitionSha256(plan) !== reviewedSha256)
      throw new Error('Transition source, configuration, or file bytes changed since review');
    if (plan.unclaimedPaths.length > 0)
      throw new Error(`Transition has unclaimed destinations: ${plan.unclaimedPaths.join(', ')}`);
    const result = publishReviewedManagerTransition(projectRoot, materialization, {
      publicationSha256: plan.publicationSha256,
      previous: Object.fromEntries(
        plan.files.map((file) => [file.relativePath, file.before?.sha256 ?? null]),
      ),
      transition: {
        reviewedSha256,
        sourceSha256: plan.sourceSha256,
        managerBeforeSha256: plan.managerBefore.sha256,
        projectRoot: plan.projectRoot,
        rootIdentity: plan.rootIdentity,
      },
    });
    if (snapshot(projectRoot, '.revealui/manager.json')?.sha256 !== plan.managerAfter.sha256)
      throw new Error('Transition manager publication does not match the reviewed result');
    return { managerPath: managerPath(projectRoot), reviewedSha256, paths: result.paths };
  });
}
