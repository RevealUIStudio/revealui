/**
 * Which coding tools the agent-stream route may load.
 *
 * Default deny. Only the read-only set loads unless an operator explicitly
 * opts in to the write-capable set on a self-hosted deployment.
 *
 * Write-capable set: file_write, file_edit, shell_exec, git_ops, test_runner,
 * lint_fix. They load only when ALL of these hold:
 *   1. REVEALUI_ENABLE_WRITE_CODING_TOOLS is exactly "true"
 *   2. the process is not running on Vercel (process.env.VERCEL is unset)
 *   3. the deployment mode is not "hosted" (the revealui.com SaaS)
 *   4. the request is not the free local tier
 *
 * Layers that sit around this gate, for the record:
 *   - blockCodingSurface (agent-stream.ts): under the low_trust_review preset in
 *     enforce mode the whole coding surface is skipped, no tool loads at all.
 *   - applyAgentToolGovernance (agent-tool-governance.ts): wraps each loaded
 *     tool and calls authorizeAgentTool per execute. Exec-class tools
 *     (shell_exec, git_ops, test_runner, lint_fix) need an explicit
 *     agent:exec:<tool> grant, and the stream principal carries no grants, so
 *     they are denied today. Mutate-class tools (file_write, file_edit) are
 *     allowed by role for owner, admin, editor and agent. Governance is a
 *     per-call policy, not a load-time gate, so it is not relied on here.
 *   - createCodingTools (packages/ai) also drops write-capable tools whenever
 *     process.env.VERCEL is set.
 */

import { detectDeploymentMode, type EnvMap } from './validate-startup.js';

/** Read-only coding tools (inside the project root, denied-path patterns apply). */
export const READ_ONLY_CODING_TOOLS = [
  'file_read',
  'file_glob',
  'file_grep',
  'project_context',
] as const;

/** Tools that write files or run processes. Never loaded on hosted. */
export const WRITE_CAPABLE_CODING_TOOLS = [
  'file_write',
  'file_edit',
  'shell_exec',
  'git_ops',
  'test_runner',
  'lint_fix',
] as const;

export const WRITE_CODING_TOOLS_ENV = 'REVEALUI_ENABLE_WRITE_CODING_TOOLS';

/** True only for an explicit self-host opt-in that is not on Vercel or hosted. */
export function writeCodingToolsEnabled(env: EnvMap): boolean {
  if (env[WRITE_CODING_TOOLS_ENV] !== 'true') return false;
  if (env.VERCEL) return false;
  if (detectDeploymentMode(env) === 'hosted') return false;
  return true;
}

/**
 * The tool names to pass as `include` to createCodingTools.
 * Always an explicit list, so a missing include can never mean "everything".
 */
export function resolveCodingToolInclude(opts: { isLocalOnly: boolean; env: EnvMap }): string[] {
  if (opts.isLocalOnly) return [...READ_ONLY_CODING_TOOLS];
  if (!writeCodingToolsEnabled(opts.env)) return [...READ_ONLY_CODING_TOOLS];
  return [...READ_ONLY_CODING_TOOLS, ...WRITE_CAPABLE_CODING_TOOLS];
}
