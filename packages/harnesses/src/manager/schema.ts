import { z } from 'zod';

/**
 * Project manager manifest (`.revealui/manager.json`).
 *
 * First-party authority lives in .revealui. Third-party adapters reference
 * this tree and receive configured projections; none owns policy.
 */
export const ManagerSchema = z.object({
  version: z.literal(1).default(1),
  /** Human-readable project name */
  name: z.string().min(1).default('RevealUI project'),
  /** Relative content root under .revealui */
  contentRoot: z.string().default('content'),
  /** Day-to-day free surfaces (fleet uses .jv TRACKER; products may override) */
  tracker: z
    .object({
      path: z.string().default('docs/TRACKER.md'),
      note: z.string().optional(),
    })
    .default({ path: 'docs/TRACKER.md' }),
  /** Adapters that may materialize thin stubs pointing here */
  adapters: z
    .array(
      z
        .object({
          id: z.enum([
            'claude-code',
            'cursor',
            'opencode',
            'vscode',
            'grok',
            'revealui-agent',
            'revdev',
          ]),
          /** Vendor tree relative to project root (null = consume .revealui/content) */
          projectTree: z.string().nullable().default(null),
          /** Legacy equal input is normalized by adapter ownership below. */
          rank: z.enum(['equal', 'first-party', 'third-party']).default('equal'),
        })
        .transform((adapter) => ({
          ...adapter,
          rank: (adapter.id === 'revealui-agent' || adapter.id === 'revdev'
            ? 'first-party'
            : 'third-party') as 'first-party' | 'third-party',
        })),
    )
    .default([
      { id: 'claude-code', projectTree: '.claude', rank: 'third-party' },
      { id: 'cursor', projectTree: '.cursor', rank: 'third-party' },
      { id: 'opencode', projectTree: '.opencode', rank: 'third-party' },
      { id: 'vscode', projectTree: null, rank: 'third-party' },
      { id: 'grok', projectTree: '.grok', rank: 'third-party' },
      { id: 'revealui-agent', projectTree: null, rank: 'first-party' },
      { id: 'revdev', projectTree: null, rank: 'first-party' },
    ]),
  mcp: z
    .object({
      /** Path to mcp config with env-var token refs only (never secrets) */
      configPath: z.string().default('mcp.json'),
    })
    .default({ configPath: 'mcp.json' }),
  /** Package that owns definitions (build-time SSOT) */
  contentPackage: z.string().default('@revealui/harnesses'),
});

export type ManagerInput = z.input<typeof ManagerSchema>;

export type ManagerConfig = z.infer<typeof ManagerSchema>;

export const MANAGER_DIR = '.revealui';
export const MANAGER_FILE = 'manager.json';
export const MANAGER_CONTENT_DIR = 'content';
