/**
 * Claude Code / manager content generator (GAP-406)
 *
 * Primary emit lands under the **project manager** tree:
 *   `.revealui/content/{rules,commands,agents,skills}/`
 *
 * Vendor homes (`.claude`, `.cursor`, …) are third-party projections.
 * Thin stubs that *reference* the manager are produced by
 * `revealui-harnesses manager materialize` — not by forking policy here.
 *
 * Package definitions in `@revealui/harnesses` remain build-time SSOT.
 */

import type { ResolverContext } from '../resolvers/types.js';
import type { Agent, Command, Manifest, Rule, Skill } from '../schemas/index.js';
import type { ContentGenerator, GeneratedFile } from './types.js';
import { MANAGER_CONTENT_OUTPUT } from './types.js';

const CONTENT = MANAGER_CONTENT_OUTPUT;

// Characters that force a YAML scalar to be quoted (fleet no-regex hardline:
// Set membership over a character class, per .claude/rules/no-regex.md).
const YAML_QUOTING_CHARS = new Set([
  ':',
  '#',
  '\n',
  '\r', // bare CR is a YAML break character; unquoted it can split the scalar

  '"',
  "'",
  '{',
  '}',
  '[',
  ']',
  ',',
  '&',
  '*',
  '?',
  '|',
  '>',
  '!',
  '%',
  '@',
  '`',
]);

function needsYamlQuoting(value: string): boolean {
  if (value.trim() !== value) return true;
  for (const char of value) {
    if (YAML_QUOTING_CHARS.has(char)) return true;
  }
  return false;
}

function yamlEscape(value: string): string {
  if (needsYamlQuoting(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function ensureNl(body: string): string {
  return body.endsWith('\n') ? body : `${body}\n`;
}

export class RevealUIContentGenerator implements ContentGenerator {
  readonly id: string = 'revealui';
  /** Manager content root — not a vendor-private tree. */
  readonly outputDir: string = CONTENT;

  generateRule(rule: Rule, _ctx: ResolverContext): GeneratedFile[] {
    return [
      {
        relativePath: `${this.outputDir}/rules/${rule.id}.md`,
        content: ensureNl(rule.content),
      },
    ];
  }

  generateCommand(cmd: Command, _ctx: ResolverContext): GeneratedFile[] {
    const frontmatter = ['---', `description: ${yamlEscape(cmd.description)}`];
    if (cmd.argumentHint) frontmatter.push(`argument-hint: ${yamlEscape(cmd.argumentHint)}`);
    if (cmd.disableModelInvocation) frontmatter.push('disable-model-invocation: true');
    frontmatter.push('---');
    return [
      {
        relativePath: `${this.outputDir}/commands/${cmd.id}.md`,
        content: `${frontmatter.join('\n')}\n\n${ensureNl(cmd.content)}`,
      },
    ];
  }

  generateAgent(agent: Agent, _ctx: ResolverContext): GeneratedFile[] {
    const frontmatter = [
      '---',
      `name: ${yamlEscape(agent.id)}`,
      `description: ${yamlEscape(agent.description)}`,
    ];
    if (agent.isolation === 'worktree') frontmatter.push('isolation: worktree');
    if (agent.tools.length > 0) {
      frontmatter.push(`tools: ${agent.tools.join(', ')}`);
    }
    frontmatter.push('---');
    return [
      {
        relativePath: `${this.outputDir}/agents/${agent.id}.md`,
        content: `${frontmatter.join('\n')}\n\n${ensureNl(agent.content)}`,
      },
    ];
  }

  generateSkill(skill: Skill, _ctx: ResolverContext): GeneratedFile[] {
    if (skill.skipFrontmatter) {
      return [
        {
          relativePath: `${this.outputDir}/skills/${skill.id}/SKILL.md`,
          content: ensureNl(skill.content),
        },
      ];
    }
    const frontmatter = [
      '---',
      `name: ${yamlEscape(skill.id)}`,
      `description: ${yamlEscape(skill.description)}`,
    ];
    if (skill.disableModelInvocation) frontmatter.push('disable-model-invocation: true');
    frontmatter.push('---');
    return [
      {
        relativePath: `${this.outputDir}/skills/${skill.id}/SKILL.md`,
        content: `${frontmatter.join('\n')}\n\n${ensureNl(skill.content)}`,
      },
    ];
  }

  generateAll(manifest: Manifest, ctx: ResolverContext): GeneratedFile[] {
    const files: GeneratedFile[] = [];
    for (const rule of manifest.rules) {
      files.push(...this.generateRule(rule, ctx));
    }
    for (const cmd of manifest.commands) {
      files.push(...this.generateCommand(cmd, ctx));
    }
    for (const agent of manifest.agents) {
      files.push(...this.generateAgent(agent, ctx));
    }
    for (const skill of manifest.skills) {
      files.push(...this.generateSkill(skill, ctx));
    }
    return files;
  }
}

/** Third-party Claude projection of the first-party content format. */
export class ClaudeCodeGenerator extends RevealUIContentGenerator {
  override readonly id = 'claude-code';
  override readonly outputDir = '.claude';
}
