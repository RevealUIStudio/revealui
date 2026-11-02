import { z } from 'zod';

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
export const SkillBundleSchema = z.object({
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

export const DeliveryIntentSchema = z.object({
  planSha256: hex(64),
  previous: z.record(RelativeManagerPathSchema, hex(64).nullable()),
});
export type DeliveryIntent = z.infer<typeof DeliveryIntentSchema>;

/**
 * Project manager manifest (`.revealui/manager.json`).
 *
 * Equal vendor authority: Claude, Grok, Cursor, OpenCode, VSCode, RevDev all
 * *reference* this tree; none is the policy SSOT (GAP-406 / GAP-293).
 */
export const ManagerSchema = z.object({
  version: z.literal(1).default(1),
  /** Human-readable project name */
  name: z.string().min(1).default('RevealUI project'),
  /** Relative content root under .revealui */
  contentRoot: RelativeManagerPathSchema.default('content'),
  /** Day-to-day free surfaces (fleet uses .jv TRACKER; products may override) */
  tracker: z
    .object({
      path: RelativeManagerPathSchema.default('docs/TRACKER.md'),
      note: z.string().optional(),
    })
    .default({ path: 'docs/TRACKER.md' }),
  /** Adapters that may materialize thin stubs pointing here */
  adapters: z
    .array(
      z.object({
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
    .object({
      /** Path to mcp config with env-var token refs only (never secrets) */
      configPath: RelativeManagerPathSchema.default('mcp.json'),
    })
    .default({ configPath: 'mcp.json' }),
  /** Generated content ownership is native; unowned files are never adopted by byte equality. */
  generatedFiles: z
    .record(
      RelativeManagerPathSchema,
      z.object({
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

export const MANAGER_DIR = '.revealui';
export const MANAGER_FILE = 'manager.json';
export const MANAGER_CONTENT_DIR = 'content';
