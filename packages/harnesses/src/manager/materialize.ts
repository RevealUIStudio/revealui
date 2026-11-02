import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildManifest } from '../content/definitions/index.js';
import { grokCommandPath, grokRulePathForDefinitionId } from '../content/generators/grok.js';
import { generateContent, resolveProjectContent } from '../content/generators/index.js';
import type { GeneratedFile } from '../content/generators/types.js';
import { alwaysOnRuleIds } from '../content/preamble-ids.js';
import { resolveTemplate } from '../content/resolvers/index.js';
import { skillBundleFiles } from '../content/skill-bundles.js';
import {
  claudeRulePathForDefinitionId,
  planManagerAdapterContent,
  projectRuleAdapters,
  type WriteManagerAdapterContentResult,
  writeManagerAdapterContent,
} from '../content/write-manager-adapters.js';
import {
  claudeSettingsHasStudioLocalKg,
  grokTomlHasStudioLocalKg,
  planStudioLocalKgMcp,
} from '../session/studio-local-kg-mcp.js';
import { tokenBudgetJsonText } from '../token-budget.js';
import { atomicWriteSync } from '../workboard/file-lock.js';
import { checkCodexDelivery, codexPointerFiles } from './codex.js';
import { GROK_HOOK_FILES, GROK_HOOK_TEMPLATE_DIR } from './grok-session-hooks.js';
import {
  assertManagedDestination,
  contentRootPath,
  contentRootRelative,
  loadManager,
  managerPath,
  readManagerTextFile,
} from './paths.js';
import { withManagerLock } from './publication.js';

export { contentRootPath, loadManager, managerPath } from './paths.js';

import { MANAGER_DIR, MANAGER_FILE, type ManagerConfig, ManagerSchema } from './schema.js';

const STUB_HEADER = `> **RevealUI manager.** Policy and skills are owned by \`.revealui/\`.
> This vendor tree is an **adapter stub only** (equal rank with every other vendor).
> Do not fork hardlines here. Edit package definitions → generate into \`{{CONTENT_ROOT}}/\`.
> **Quality over speed:** correctness and proof outrank throughput in every session.
`;

function adapterBody(projectRoot: string, body: string, config: ManagerConfig): string {
  return resolveTemplate(body, { projectRoot, managerConfig: config });
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === 'ENOENT'
  );
}

/** Read UTF-8 file contents, or null when missing (no existsSync TOCTOU). */
function readFileOrNull(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

/**
 * Write manager.json (pretty).
 * Always performs a single writeFileSync after mkdir — no existsSync/read
 * then write race (CodeQL js/file-system-race). Manager files are small.
 */
export function writeManager(projectRoot: string, config?: ManagerConfig): string {
  const path = managerPath(projectRoot);
  const next = managerConfigText(config);
  assertManagedDestination(projectRoot, `${MANAGER_DIR}/${MANAGER_FILE}`);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteSync(path, next);
  return path;
}

/** One serialization contract for preview, durable intent and final manager state. */
export function managerConfigText(config?: ManagerConfig): string {
  return `${JSON.stringify(ManagerSchema.parse(config ?? {}), null, 2)}\n`;
}

/**
 * Persist manager.json without clobbering project-specific fields.
 * When no explicit config is passed, re-load via loadManager (defaults if
 * missing) so monorepo name/tracker notes survive `manager materialize`.
 */
export function writeManagerPreserving(projectRoot: string, config?: ManagerConfig): string {
  if (config !== undefined) {
    return writeManager(projectRoot, config);
  }
  return writeManager(projectRoot, loadManager(projectRoot));
}

/** Thin Claude project stub: one rule file that points at the manager. */
function claudeStubFiles(projectRoot: string, config: ManagerConfig): GeneratedFile[] {
  const rel = join('.claude', 'rules', '00-revealui-manager.md');
  const body = `${STUB_HEADER}
# RevealUI manager (Claude adapter)

1. Open **\`.revealui/manager.json\`** for project authority.
2. Shared policy SSOT: package definitions → **\`{{CONTENT_ROOT}}/\`** (materialize).
3. Claude loads \`.claude/rules/\`: definition-backed rule bodies are **mirrored** from content (GAP-421 phase 2); project-specific rules are authored under \`{{CONTENT_ROOT}}/rules/\`; this stub is adapter-only.
4. Day-to-day free surfaces: path in \`manager.json\` → \`tracker.path\` (fleet: \`docs/TRACKER.md\`).
5. Product I/O: RevealUI MCP only (device token via \`rfg\` / revvault) — not vendor side channels.
6. Equal vendors: Claude is not more authoritative than Grok, Cursor, or OpenCode.

See \`.revealui/README.md\`.
`;
  return [{ relativePath: rel, content: adapterBody(projectRoot, body, config) }];
}

/** Thin Cursor stub: equal-rank adapter pointing at the project manager. */
function cursorStubFiles(projectRoot: string, config: ManagerConfig): GeneratedFile[] {
  const rel = join('.cursor', 'revealui-manager.md');
  const files: GeneratedFile[] = [
    {
      relativePath: rel,
      content: adapterBody(
        projectRoot,
        `${STUB_HEADER}
# RevealUI manager (Cursor adapter)

1. Open **\`.revealui/manager.json\`** for project authority.
2. Shared rules/skills: **\`{{CONTENT_ROOT}}/\`** (generated from \`@revealui/harnesses\`).
3. Day-to-day free surfaces: path in \`manager.json\` → \`tracker.path\` (fleet: \`docs/TRACKER.md\`).
4. Product I/O: RevealUI MCP only (device token via \`rfg\` / revvault) — not vendor side channels.
5. Equal vendors: Cursor is not more authoritative than Claude, Grok, or OpenCode.

\`manager materialize\` also emits \`.cursor/hooks.json\` (command hooks → \`revealui-harnesses hook cursor\`).
Do not fork hardline policy under \`.cursor/rules/\`; edit package definitions instead.

See \`.revealui/README.md\`.
`,
        config,
      ),
    },
  ];
  return files;
}

/** Thin OpenCode stub: equal-rank adapter pointing at the project manager. */
function openCodeStubFiles(projectRoot: string, config: ManagerConfig): GeneratedFile[] {
  const rel = join('.opencode', 'revealui-manager.md');
  const files: GeneratedFile[] = [
    {
      relativePath: rel,
      content: adapterBody(
        projectRoot,
        `${STUB_HEADER}
# RevealUI manager (OpenCode adapter)

0. Control layer first: \`revealui-harnesses session adapter opencode\`.
   This file does not author policy.
1. Open **\`.revealui/manager.json\`** for project authority.
2. Shared rules/skills: **\`{{CONTENT_ROOT}}/\`** (generated from \`@revealui/harnesses\`).
3. Day-to-day free surfaces: path in \`manager.json\` → \`tracker.path\` (fleet: \`docs/TRACKER.md\`).
4. Product I/O: RevealUI MCP only (device token via \`rfg\` / revvault) — not vendor side channels.
5. Equal vendors: OpenCode is not more authoritative than Claude, Grok, or Cursor.

\`manager materialize\` also emits \`.opencode/agents/\` and \`.opencode/commands/\` from package definitions.
Policy text is not owned under \`.opencode/\`.

See \`.revealui/README.md\`.
`,
        config,
      ),
    },
  ];
  return files;
}

/**
 * Grok load path is `.grok/` (projectTree). Materialize writes the adapter
 * note plus SessionStart/SessionEnd/PreToolUse hook templates. The grok
 * content generator (writeManagerAdapterContent) emits preamble-tier-1
 * rules into `.grok/rules/` and slash commands into `.grok/commands/`.
 * RevKit `rfg` / bootstrap deploys hook JSON to Grok's vendor attach
 * point. Do not document a home `cp` recipe.
 */
function grokPointerFiles(projectRoot: string, config: ManagerConfig): GeneratedFile[] {
  const rel = join(MANAGER_DIR, 'adapters', 'grok.md');
  const files: GeneratedFile[] = [
    {
      relativePath: rel,
      content: adapterBody(
        projectRoot,
        `${STUB_HEADER}
# RevealUI manager (Grok adapter)

Machine home (\`~/.grok\`) must stay **pointer-thin**. When cwd is this project:

1. Read \`.revealui/manager.json\`
2. Shared policy: \`{{CONTENT_ROOT}}/\` (SSOT). Grok's **load path** is
   \`.grok/rules/\` (preamble tier 1) + \`.grok/commands/\` (slash commands) +
   \`.grok/skills/rule-*/\` (on-demand), generated by \`manager materialize\`.
   Do not set \`[compat.claude] rules = true\` — that re-ingests the Claude vendor dump.
3. Open \`tracker.path\` from the manager (fleet TRACKER)
4. Product work via RevealUI MCP (\`rfg\`)

## Peer session hooks (control layer)

Templates (SSOT, regenerated by \`manager materialize\`):

- \`.revealui/adapters/grok/hooks/session-start.json\`
- \`.revealui/adapters/grok/hooks/session-end.json\`
- \`.revealui/adapters/grok/hooks/pre-tool.json\`
- \`.revealui/adapters/grok/hooks/cap-tool-output.json\`
- \`.revealui/adapters/grok/token-budget.json\`

\`token-budget.json\` is the compact contract from \`src/token-budget.ts\`
(parent compact tokens, snapshot headroom, grep/shell output cap). RevKit
copies the hook allowlist, installs \`cap-tool-output.js\`, and writes
\`compaction_at_tokens\` plus \`auto_compact_threshold_percent\` from that
file. Do not hand-edit the integers in \`~/.grok/config.toml\`.

RevKit deploys those templates to Grok's vendor attach point on \`rfg\`
launch and on \`bootstrap.sh\` (same pattern as git \`core.hooksPath\`).
Do not \`cp\` policy into \`$HOME/.grok\` by hand.

PreToolUse must be able to deny. The installed \`pre-tool.json\` runs
\`public-security-comment-pretool.cjs\`, which forwards to
\`revealui-harnesses hook grok\` and **must not** wrap that forward in
\`|| true\` (swallows exit 2).

What SessionStart/SessionEnd run (warn-only, never blocks the session):

| Boundary | Control surface |
|----------|-----------------|
| SessionStart | \`tracker-session-check.js\` (manager + TRACKER) |
| SessionStart | \`[menu] CURRENT-HANDOFF\` pointer (session deltas; continue = \`/pickup\`) |
| SessionStart / SessionEnd | \`revealui-harnesses hotfix check\` (GAP-405 control layer) |
| SessionStart / SessionEnd | \`revealui-harnesses tmpscript check\` (GAP-295 control layer) |
| SessionStart | \`revealui-harnesses session adapter grok\` (control layer first, then this adapter) |
| SessionStart | \`revealui-harnesses session register --backend grok\` (soft if daemon down) |
| SessionEnd | \`revealui-harnesses session end\` (signed when identity cached; soft if daemon down) |
| PreToolUse | public-comment gate, then \`hook grok\` (deny is exit 2) |

Do not hand-copy hardlines into \`~/.grok/rules/\` or \`.grok/rules/\`.
Generated preamble-tier-1 files under \`.grok/rules/<id>.md\` are the Grok
analog of GAP-421 Claude mirrors, not a second authoring home.
Do not invent a second hotfix registry.
Rebuild \`@revealui/harnesses\` so \`dist/cli.js session\` / \`hook grok\` are available.
`,
        config,
      ),
    },
  ];

  // Hook JSON templates in the project tree. RevKit (rfg / bootstrap) copies
  // the allowlist to Grok's vendor attach point. Materialize does not write HOME.
  for (const [name, body] of Object.entries(GROK_HOOK_FILES)) {
    const hookRel = join(GROK_HOOK_TEMPLATE_DIR, name);
    files.push({ relativePath: hookRel, content: body.endsWith('\n') ? body : `${body}\n` });
  }

  const budgetRel = join(MANAGER_DIR, 'adapters', 'grok', 'token-budget.json');
  files.push({ relativePath: budgetRel, content: tokenBudgetJsonText() });

  return files;
}

/**
 * GAP-293 Phase A: RevDev consumes `{{CONTENT_ROOT}}` as SSOT.
 * No second emit tree (would twin the claude-code generator).
 */
function revDevPointerFiles(projectRoot: string, config: ManagerConfig): GeneratedFile[] {
  const rel = join(MANAGER_DIR, 'adapters', 'revdev.md');
  const files: GeneratedFile[] = [
    {
      relativePath: rel,
      content: adapterBody(
        projectRoot,
        `${STUB_HEADER}
# RevealUI manager (RevDev adapter)

RevDev Studio, Console, and the daemon are an **equal adapter**. They **read**
the project manager and generated content. They do not own a second rules tree.

When cwd is this project:

1. Read **\`.revealui/manager.json\`**
2. Read **\`{{CONTENT_ROOT}}/\`** for shared policy (SSOT after \`manager materialize\`)
3. Open \`tracker.path\` from the manager (fleet TRACKER)
4. Product I/O: RevealUI MCP (\`rfg\`) — not a vendor side channel
5. Local inference stays on snaps / Ollama via the daemon. No Anthropic SDK.

Do not create \`~/.revdev/rules/\` hardline copies. Do not emit a parallel
generator that duplicates \`{{CONTENT_ROOT}}/\`. Use the manager's delivered skill
catalog. Confirm invocation support with the installed runtime before starting
a workflow.

See \`.revealui/README.md\` and \`.jv/docs/gap-specs/GAP-293-revdev-harness-parity-design.md\`.
`,
        config,
      ),
    },
  ];
  return files;
}

export interface ManagerSetupPlan {
  files: GeneratedFile[];
  merges: Record<string, string | null>;
}

/** Plan selected setup output without writing any destination. */
export function managerSetupFiles(
  projectRoot: string,
  adapters: readonly string[],
  config = loadManager(projectRoot),
): ManagerSetupPlan {
  const files: GeneratedFile[] = [];
  const merges: Record<string, string | null> = {};
  for (const id of adapters) {
    if (id === 'claude-code') files.push(...claudeStubFiles(projectRoot, config));
    else if (id === 'codex') {
      const planned = codexPointerFiles(projectRoot, config);
      files.push(...planned.files);
      Object.assign(merges, planned.merges);
    } else if (id === 'cursor') files.push(...cursorStubFiles(projectRoot, config));
    else if (id === 'opencode') files.push(...openCodeStubFiles(projectRoot, config));
    else if (id === 'grok') files.push(...grokPointerFiles(projectRoot, config));
    else if (id === 'revdev') files.push(...revDevPointerFiles(projectRoot, config));
  }
  const mcp = planStudioLocalKgMcp(projectRoot, {
    claude: adapters.includes('claude-code'),
    grok: adapters.includes('grok'),
  });
  files.push(...mcp.files);
  Object.assign(merges, mcp.merges);
  return { files, merges };
}

/** Standalone adapter entrypoints use the same publication owner. */
function materializeSetup(projectRoot: string, adapter: string): string {
  const [pointer] = writeManagerAdapterContent(projectRoot, {
    generatorIds: [],
    setupAdapters: [adapter],
  }).setupPaths;
  if (!pointer) throw new Error(`No setup pointer for adapter: ${adapter}`);
  return pointer;
}
export function materializeClaudeStub(projectRoot: string): string {
  return materializeSetup(projectRoot, 'claude-code');
}
export function materializeCursorStub(projectRoot: string): string {
  return materializeSetup(projectRoot, 'cursor');
}
export function materializeOpenCodeStub(projectRoot: string): string {
  return materializeSetup(projectRoot, 'opencode');
}
export function materializeGrokPointer(projectRoot: string): string {
  return materializeSetup(projectRoot, 'grok');
}
export function materializeRevDevPointer(projectRoot: string): string {
  return materializeSetup(projectRoot, 'revdev');
}

export interface MaterializeResult {
  managerPath: string;
  stubs: string[];
  content: WriteManagerAdapterContentResult;
}

/** Publish the complete selected manager setup/content set under one owner lock. */
export function materializeManager(
  projectRoot: string,
  options?: {
    config?: ManagerConfig;
    adapters?: Array<'claude-code' | 'codex' | 'cursor' | 'opencode' | 'grok' | 'revdev'>;
    revskillsRoot?: string;
  },
): MaterializeResult {
  return withManagerLock(projectRoot, () => {
    const current = loadManager(projectRoot);
    if (
      options?.config &&
      current.publication &&
      JSON.stringify(options.config) !== JSON.stringify(current)
    ) {
      throw new Error('Pending manager publication conflicts with requested config');
    }
    const content = writeManagerAdapterContent(projectRoot, {
      setupAdapters: options?.adapters,
      revskillsRoot: options?.revskillsRoot,
      config: options?.config,
    });
    return { managerPath: managerPath(projectRoot), stubs: content.setupPaths, content };
  });
}

export interface ManagerCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * True when the content tree has at least one non-empty nested path (rules,
 * commands, agents, or skills). Used by checkManager (GAP-421 content ADR).
 */
function contentTreeHasFiles(contentRoot: string): boolean {
  try {
    const top = readdirSync(contentRoot, { withFileTypes: true });
    for (const entry of top) {
      if (entry.isFile() && entry.name !== '.gitkeep') return true;
      if (entry.isDirectory()) {
        const nested = readdirSync(join(contentRoot, entry.name), { withFileTypes: true });
        if (nested.some((e) => e.isFile() || e.isDirectory())) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Required delivery for registered adapters fails closed; optional orientation may warn. */
export function checkManager(projectRoot: string): ManagerCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const mPath = managerPath(projectRoot);
  let managerText: string | null;
  try {
    assertManagedDestination(projectRoot, `${MANAGER_DIR}/${MANAGER_FILE}`);
    managerText = readFileOrNull(mPath);
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Manager configuration unavailable: ${error instanceof Error ? error.message : String(error)}`,
      ],
      warnings,
    };
  }
  let parsedConfig: ManagerConfig | undefined;
  if (managerText === null) {
    errors.push(
      `missing ${MANAGER_DIR}/${MANAGER_FILE} — run: revealui-harnesses manager materialize`,
    );
  } else {
    try {
      parsedConfig = ManagerSchema.parse(JSON.parse(managerText) as unknown);
    } catch (err) {
      errors.push(`invalid manager.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // GAP-421 content materialization ADR phase 1: absent/empty content tree is
  // a hard error once manager.json exists (materialize writes both).
  if (parsedConfig?.publication)
    errors.push('Manager publication incomplete; retry the same reviewed materialization plan');
  if (!parsedConfig || parsedConfig.publication) return { ok: false, errors, warnings };
  if (parsedConfig !== undefined) {
    try {
      const plan = planManagerAdapterContent(projectRoot);
      for (const file of plan.files) {
        // Controlled owner containers retain their established field/section
        // comparison below. Project canonical sources are excluded by the
        // shared planner; retired records are not active delivery targets.
        if (file.relativePath in plan.merges) continue;
        assertManagedDestination(projectRoot, file.relativePath);
        const originalOwner = parsedConfig.generatedFiles[file.relativePath];
        const expectedOwner = plan.generatedFiles[file.relativePath];
        if (
          !(originalOwner && expectedOwner) ||
          originalOwner.source !== expectedOwner.source ||
          originalOwner.sha256 !== expectedOwner.sha256 ||
          readManagerTextFile(join(projectRoot, file.relativePath)) !== file.content
        ) {
          errors.push(`missing, modified, or unowned generated output: ${file.relativePath}`);
        }
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    try {
      const setup = managerSetupFiles(
        projectRoot,
        parsedConfig.adapters.map((adapter) => adapter.id),
        parsedConfig,
      );
      for (const file of setup.files) {
        assertManagedDestination(projectRoot, file.relativePath);
        const actual = readFileOrNull(join(projectRoot, file.relativePath));
        const owner = parsedConfig.generatedFiles[file.relativePath];
        if (file.relativePath in setup.merges) {
          let matches = actual === file.content;
          if (file.relativePath === '.claude/settings.json' && actual !== null) {
            const managedServer = (text: string) => {
              const value = JSON.parse(text).mcpServers?.['knowledge-graph'];
              return value && typeof value === 'object' && !Array.isArray(value)
                ? JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                : null;
            };
            matches = managedServer(actual) === managedServer(file.content);
          }
          if (!matches) errors.push(`missing or stale managed setup fields: ${file.relativePath}`);
        } else if (
          !owner ||
          actual !== file.content ||
          createHash('sha256')
            .update(actual ?? '')
            .digest('hex') !== owner.sha256
        ) {
          errors.push(`missing, modified, or unowned setup: ${file.relativePath}`);
        }
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    const contentRoot = contentRootPath(projectRoot, parsedConfig);
    if (!contentTreeHasFiles(contentRoot)) {
      errors.push(
        `missing or empty ${MANAGER_DIR}/${parsedConfig.contentRoot}/ — run: revealui-harnesses manager materialize`,
      );
    } else {
      // Phase 2: definition rule bodies under .claude/rules must match content
      // (Claude load path). Project-specific sources stay under manager content.
      const packageManifest = buildManifest();
      let resolved: ReturnType<typeof resolveProjectContent>;
      try {
        resolved = resolveProjectContent(packageManifest, { projectRoot });
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        return { ok: false, errors, warnings };
      }
      const manifest = resolved.manifest;
      const registered = new Set(parsedConfig.adapters.map((adapter) => adapter.id));
      if (registered.has('claude-code')) {
        try {
          const definitionIds = new Set(
            manifest.rules
              .filter((rule) => !resolved.projectRuleIds.has(rule.id))
              .map((rule) => rule.id),
          );
          const pointers = projectRuleAdapters(
            projectRoot,
            contentRootRelative(parsedConfig),
            definitionIds,
          );
          const expected = new Map(pointers.map((file) => [file.relativePath, file.content]));
          for (const [relative, body] of expected) {
            assertManagedDestination(projectRoot, relative);
            if (readFileOrNull(join(projectRoot, relative)) !== body) {
              errors.push(
                `stale generated ${relative} — regenerate from canonical .revealui content`,
              );
            }
          }
          assertManagedDestination(projectRoot, '.claude/rules/00-revealui-manager.md');
          let names: string[] = [];
          try {
            names = readdirSync(join(projectRoot, '.claude/rules'));
          } catch (error) {
            if (!isEnoent(error)) throw error;
          }
          for (const name of names) {
            if (
              !name.endsWith('.md') ||
              name.startsWith('00-') ||
              definitionIds.has(name.slice(0, -3))
            )
              continue;
            if (!expected.has(claudeRulePathForDefinitionId(name.slice(0, -3)))) {
              errors.push(
                `missing canonical ${join(contentRootRelative(parsedConfig), 'rules', name)} — migrate the reviewed project rule`,
              );
            }
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }

      const expectedContent = generateContent('revealui', packageManifest, { projectRoot });
      for (const file of expectedContent) {
        try {
          assertManagedDestination(projectRoot, file.relativePath);
          if (readFileOrNull(join(projectRoot, file.relativePath)) !== file.content) {
            errors.push(
              `missing or stale ${file.relativePath} — run: revealui-harnesses manager materialize`,
            );
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      const grokAlwaysOn = alwaysOnRuleIds(manifest);
      for (const rule of manifest.rules) {
        const contentRel = join(MANAGER_DIR, parsedConfig.contentRoot, 'rules', `${rule.id}.md`);
        const contentAbs = join(projectRoot, contentRel);
        const claudeRel = claudeRulePathForDefinitionId(rule.id);
        const claudeAbs = join(projectRoot, claudeRel);
        const contentBody = readFileOrNull(contentAbs);
        const claudeBody = registered.has('claude-code') ? readFileOrNull(claudeAbs) : null;
        if (contentBody === null) {
          errors.push(`missing ${contentRel} — run: revealui-harnesses manager materialize`);
          continue;
        }
        if (registered.has('claude-code') && claudeBody === null) {
          errors.push(
            `missing ${claudeRel} (GAP-421 phase 2: definition rules must load under .claude/rules) — run: revealui-harnesses manager materialize`,
          );
          continue;
        }
        if (
          registered.has('claude-code') &&
          !resolved.projectRuleIds.has(rule.id) &&
          claudeBody !== contentBody
        ) {
          errors.push(
            `dual drift: ${claudeRel} !== ${contentRel} — run: revealui-harnesses manager materialize`,
          );
        }
        if (registered.has('grok') && grokAlwaysOn.has(rule.id)) {
          const grokRel = grokRulePathForDefinitionId(rule.id);
          const grokBody = readFileOrNull(join(projectRoot, grokRel));
          if (grokBody === null) {
            errors.push(
              `missing ${grokRel} (Grok load path: preamble tier 1) — run: revealui-harnesses manager materialize`,
            );
          } else if (grokBody !== contentBody) {
            errors.push(
              `dual drift: ${grokRel} !== ${contentRel} — run: revealui-harnesses manager materialize`,
            );
          }
        }
      }
      for (const cmd of manifest.commands) {
        if (!registered.has('grok')) continue;
        const grokCmdRel = grokCommandPath(cmd.id);
        if (readFileOrNull(join(projectRoot, grokCmdRel)) === null) {
          errors.push(
            `missing ${grokCmdRel} (Grok load path: slash commands) — run: revealui-harnesses manager materialize`,
          );
        }
      }
    }
  }

  if (parsedConfig) {
    try {
      skillBundleFiles(projectRoot, parsedConfig);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  const selected = new Set(parsedConfig?.adapters.map((adapter) => adapter.id) ?? []);
  const claudeStub = join(projectRoot, '.claude', 'rules', '00-revealui-manager.md');
  const reportAdapterIssue = (adapterId: string, message: string): void => {
    if (parsedConfig?.adapters.some((adapter) => adapter.id === adapterId)) errors.push(message);
  };
  if (parsedConfig?.adapters.some((adapter) => adapter.id === 'codex')) {
    errors.push(...checkCodexDelivery(projectRoot));
  }
  if (selected.has('claude-code') && readFileOrNull(claudeStub) === null) {
    reportAdapterIssue(
      'claude-code',
      'missing .claude/rules/00-revealui-manager.md stub (materialize claude-code)',
    );
  }
  const cursorStub = join(projectRoot, '.cursor', 'revealui-manager.md');
  if (selected.has('cursor') && readFileOrNull(cursorStub) === null) {
    reportAdapterIssue('cursor', 'missing .cursor/revealui-manager.md stub (materialize cursor)');
  }
  const cursorHooks = join(projectRoot, '.cursor', 'hooks.json');
  if (selected.has('cursor') && readFileOrNull(cursorHooks) === null) {
    reportAdapterIssue(
      'cursor',
      'missing .cursor/hooks.json (manager materialize writes cursor generator output)',
    );
  }
  const opencodeStub = join(projectRoot, '.opencode', 'revealui-manager.md');
  if (selected.has('opencode') && readFileOrNull(opencodeStub) === null) {
    reportAdapterIssue(
      'opencode',
      'missing .opencode/revealui-manager.md stub (materialize opencode)',
    );
  }
  const grokStub = join(projectRoot, MANAGER_DIR, 'adapters', 'grok.md');
  if (selected.has('grok') && readFileOrNull(grokStub) === null) {
    reportAdapterIssue('grok', 'missing .revealui/adapters/grok.md stub (materialize grok)');
  }
  const grokSpawnMap = join(projectRoot, '.grok', 'rules', '00-spawn-map.md');
  if (selected.has('grok') && readFileOrNull(grokSpawnMap) === null) {
    reportAdapterIssue('grok', 'missing .grok/rules/00-spawn-map.md (materialize grok generator)');
  }
  const grokManagerRule = join(projectRoot, '.grok', 'rules', '00-revealui-manager.md');
  if (selected.has('grok') && readFileOrNull(grokManagerRule) === null) {
    reportAdapterIssue(
      'grok',
      'missing .grok/rules/00-revealui-manager.md (materialize grok generator)',
    );
  }
  const grokPreTool = join(projectRoot, GROK_HOOK_TEMPLATE_DIR, 'pre-tool.json');
  if (selected.has('grok') && readFileOrNull(grokPreTool) === null) {
    reportAdapterIssue('grok', 'missing Grok PreToolUse template (materialize grok hooks)');
  }
  const grokCap = join(projectRoot, GROK_HOOK_TEMPLATE_DIR, 'cap-tool-output.json');
  if (selected.has('grok') && readFileOrNull(grokCap) === null) {
    reportAdapterIssue('grok', 'missing Grok output-cap template (materialize grok hooks)');
  }
  const grokBudget = join(projectRoot, MANAGER_DIR, 'adapters', 'grok', 'token-budget.json');
  if (selected.has('grok') && readFileOrNull(grokBudget) === null) {
    reportAdapterIssue('grok', 'missing Grok token-budget.json (materialize grok hooks)');
  }
  const revdevStub = join(projectRoot, MANAGER_DIR, 'adapters', 'revdev.md');
  if (selected.has('revdev') && readFileOrNull(revdevStub) === null) {
    reportAdapterIssue('revdev', 'missing .revealui/adapters/revdev.md stub (materialize revdev)');
  }
  const readme = join(projectRoot, MANAGER_DIR, 'README.md');
  if (readFileOrNull(readme) === null) {
    warnings.push('missing .revealui/README.md manager contract');
  }
  const claudeSettings = selected.has('claude-code')
    ? readFileOrNull(join(projectRoot, '.claude', 'settings.json'))
    : null;
  if (claudeSettings === null || !claudeSettingsHasStudioLocalKg(claudeSettings)) {
    reportAdapterIssue(
      'claude-code',
      'missing knowledge-graph stdio MCP in .claude/settings.json (materialize claude-code)',
    );
  }
  const grokToml = selected.has('grok')
    ? readFileOrNull(join(projectRoot, '.grok', 'config.toml'))
    : null;
  if (grokToml === null || !grokTomlHasStudioLocalKg(grokToml)) {
    reportAdapterIssue(
      'grok',
      'missing knowledge-graph stdio MCP in .grok/config.toml (materialize grok)',
    );
  }
  return { ok: errors.length === 0, errors, warnings };
}
