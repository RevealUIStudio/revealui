import { z } from 'zod';

export const MANAGER_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MANAGER_MAX_CANONICAL_BYTES = 8 * 1024 * 1024;
export const MANAGER_MAX_PLAN_BYTES = 32 * 1024 * 1024;
export const MANAGER_MAX_ENTRIES = 4096;

/** Bound plain review data before Zod clones it, including direct API callers. */
function boundedReview(value: unknown): unknown {
  let bytes = 0;
  let nodes = 0;
  function visit(item: unknown, depth: number): void {
    if (++nodes > 100000 || depth > 16) throw new Error('Manager review exceeds structural limit');
    if (typeof item === 'string') {
      if (Buffer.byteLength(item) > MANAGER_MAX_FILE_BYTES)
        throw new Error('Manager review exceeds file byte limit');
      bytes += Buffer.byteLength(JSON.stringify(item));
    } else if (item !== null && typeof item === 'object') {
      if (
        !Array.isArray(item) &&
        Object.getPrototypeOf(item) !== Object.prototype &&
        Object.getPrototypeOf(item) !== null
      )
        throw new Error('Manager review requires plain data');
      bytes += 2;
      let entries = 0;
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        if (++entries > MANAGER_MAX_ENTRIES) throw new Error('Manager review exceeds entry limit');
        if (entries > 1) bytes++;
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!(descriptor && Object.hasOwn(descriptor, 'value')))
          throw new Error('Manager review requires plain data');
        if (!Array.isArray(item)) {
          visit(key, depth + 1);
          bytes++;
        }
        visit(descriptor.value, depth + 1);
      }
      if (Array.isArray(item) && item.length !== entries)
        throw new Error('Manager review requires dense arrays');
    } else if (
      item === null ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    ) {
      bytes += JSON.stringify(item).length;
    } else throw new Error('Manager review requires JSON data');
    if (bytes > MANAGER_MAX_PLAN_BYTES) throw new Error('Manager review exceeds total byte limit');
  }
  visit(value, 0);
  return value;
}

/** Portable paths are confined to their owning project directory. */
export const RelativeManagerPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !(value.includes('\\') || value.includes(':')) &&
      value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..') &&
      [...value].every((character) => character.charCodeAt(0) >= 32),
    'Expected a portable relative path without traversal',
  );

const hex = (length: number) =>
  z
    .string()
    .length(length)
    .refine(
      (value) => [...value].every((character) => '0123456789abcdef'.includes(character)),
      'Expected lowercase hexadecimal',
    );

/** Pinned canonical Agent Skills artifacts. Source checkout paths are never persisted. */
export const SkillBundleSchema = z.strictObject({
  id: z.enum(['revealui-doctor', 'revealui-recover', 'revealui-checkpoint']),
  repository: z.literal('revskills'),
  revision: hex(40),
  files: z
    .record(RelativeManagerPathSchema, hex(64))
    .refine(
      (files) =>
        'SKILL.md' in files && 'agents/openai.yaml' in files && Object.keys(files).length <= 64,
      'A workflow bundle requires SKILL.md, explicit invocation policy and at most 64 files',
    ),
});
export type SkillBundle = z.infer<typeof SkillBundleSchema>;

const DirectoryIdentitySchema = z
  .object({
    device: z.string().min(1),
    inode: z.string().min(1),
    owner: z.string().min(1),
  })
  .strict();

export const TransitionProvenanceSchema = z
  .object({
    reviewedSha256: hex(64),
    sourceSha256: hex(64),
    managerBeforeSha256: hex(64),
    projectRoot: z.string().min(1),
    rootIdentity: DirectoryIdentitySchema,
  })
  .strict();

export const DeliveryIntentSchema = z.strictObject({
  planSha256: hex(64),
  previous: z.record(RelativeManagerPathSchema, hex(64).nullable()),
  transition: TransitionProvenanceSchema.optional(),
});
export type DeliveryIntent = z.infer<typeof DeliveryIntentSchema>;

/**
 * Project manager manifest (`.revealui/manager.json`).
 *
 * Equal vendor authority: Claude, Grok, Cursor, OpenCode, VSCode, RevDev all
 * *reference* this tree; none is the policy SSOT (GAP-406 / GAP-293).
 */
export const ManagerSchema = z.strictObject({
  version: z.literal(1).default(1),
  /** Human-readable project name */
  name: z.string().min(1).default('RevealUI project'),
  /** Relative content root under .revealui */
  contentRoot: RelativeManagerPathSchema.default('content'),
  /** Day-to-day free surfaces (fleet uses .jv TRACKER; products may override) */
  tracker: z
    .strictObject({
      path: RelativeManagerPathSchema.default('docs/TRACKER.md'),
      note: z.string().optional(),
    })
    .default({ path: 'docs/TRACKER.md' }),
  /** Adapters that may materialize thin stubs pointing here */
  adapters: z
    .array(
      z.strictObject({
        id: z.enum([
          'claude-code',
          'codex',
          'cursor',
          'opencode',
          'vscode',
          'grok',
          'revealui-agent',
          'revdev',
        ]),
        /** Vendor tree relative to project root (null = consume .revealui/content) */
        projectTree: RelativeManagerPathSchema.nullable().default(null),
        /** Equal rank — no adapter is more authoritative than another */
        rank: z.literal('equal').default('equal'),
      }),
    )
    .default([
      { id: 'revealui-agent', projectTree: null, rank: 'equal' },
      { id: 'revdev', projectTree: null, rank: 'equal' },
      { id: 'codex', projectTree: null, rank: 'equal' },
    ]),
  mcp: z
    .strictObject({
      /** Path to mcp config with env-var token refs only (never secrets) */
      configPath: RelativeManagerPathSchema.default('mcp.json'),
    })
    .default({ configPath: 'mcp.json' }),
  /** Generated content ownership is native; unowned files are never adopted by byte equality. */
  generatedFiles: z
    .record(
      RelativeManagerPathSchema,
      z.strictObject({
        source: z.string().min(1),
        sha256: z.string().length(64),
      }),
    )
    .default({}),
  skillBundles: z
    .array(SkillBundleSchema)
    .max(3)
    .refine(
      (bundles) => new Set(bundles.map((bundle) => bundle.id)).size === bundles.length,
      'Skill bundle IDs must be unique',
    )
    .default([]),
  publication: DeliveryIntentSchema.optional(),
  /** Package that owns definitions (build-time SSOT) */
  contentPackage: z.string().default('@revealui/harnesses'),
});

export type ManagerConfig = z.infer<typeof ManagerSchema>;

/** Initial native transition has no vendor or secondary adapter writer. */
export const ManagerTransitionRequestSchema = z
  .object({
    adapters: z
      .array(z.enum(['revealui-agent', 'revdev']))
      .min(1)
      .max(2)
      .refine((values) => new Set(values).size === values.length, 'Duplicate native adapter'),
    claimPaths: z
      .array(RelativeManagerPathSchema)
      .max(4096)
      .refine((values) => new Set(values).size === values.length, 'Duplicate ownership claim'),
  })
  .strict();
export type ManagerTransitionRequest = z.infer<typeof ManagerTransitionRequestSchema>;

const TransitionTextSchema = z.object({ sha256: hex(64), text: z.string() }).strict();
export const ManagerTransitionPlanSchema = z.preprocess(
  boundedReview,
  z
    .object({
      version: z.literal(1),
      projectRoot: z.string().min(1),
      rootIdentity: DirectoryIdentitySchema,
      request: ManagerTransitionRequestSchema,
      managerBefore: TransitionTextSchema,
      managerAfter: TransitionTextSchema,
      sourceSha256: hex(64),
      publicationSha256: hex(64),
      inputs: z.array(
        z
          .object({
            relativePath: RelativeManagerPathSchema,
            sha256: hex(64),
            text: z.string(),
          })
          .strict(),
      ),
      files: z.array(
        z
          .object({
            relativePath: RelativeManagerPathSchema,
            source: z.string().min(1),
            before: TransitionTextSchema.nullable(),
            after: TransitionTextSchema,
          })
          .strict(),
      ),
      unclaimedPaths: z.array(RelativeManagerPathSchema),
      retainedOwnedPaths: z.array(RelativeManagerPathSchema),
    })
    .strict(),
);
export type ManagerTransitionPlan = z.infer<typeof ManagerTransitionPlanSchema>;

export const MANAGER_DIR = '.revealui';
export const MANAGER_FILE = 'manager.json';
export const MANAGER_CONTENT_DIR = 'content';
