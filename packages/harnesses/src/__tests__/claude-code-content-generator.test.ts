import { describe, expect, it } from 'vitest';
import {
  ClaudeCodeGenerator,
  RevealUIContentGenerator,
} from '../content/generators/claude-code.js';
import {
  buildManifest,
  DEFAULT_CONTENT_GENERATOR_ID,
  generateContent,
  getGenerator,
  listGenerators,
  MANAGER_CONTENT_OUTPUT,
} from '../content/index.js';
import type { Agent, Command, Rule, Skill } from '../content/schemas/index.js';

const ctx = { projectRoot: '/test' };

describe('RevealUIContentGenerator', () => {
  it('is the default content sync generator and lands under the manager tree', () => {
    expect(DEFAULT_CONTENT_GENERATOR_ID).toBe('revealui');
    expect(MANAGER_CONTENT_OUTPUT).toBe('.revealui/content');
    expect(listGenerators()).toContain(DEFAULT_CONTENT_GENERATOR_ID);
    expect(getGenerator(DEFAULT_CONTENT_GENERATOR_ID)).toBeInstanceOf(RevealUIContentGenerator);
  });

  it('declares its output directory under the project manager', () => {
    const generator = new RevealUIContentGenerator();
    expect(generator.id).toBe(DEFAULT_CONTENT_GENERATOR_ID);
    expect(generator.outputDir).toBe(MANAGER_CONTENT_OUTPUT);
  });

  describe('generateRule', () => {
    it('writes markdown under .revealui/content/rules/', () => {
      const rule: Rule = {
        id: 'tracker-first',
        name: 'Tracker First',
        description: 'Open TRACKER first',
        scope: 'project',
        preambleTier: 1,
        tier: 'oss',
        tags: ['coordination'],
        content: '# Tracker First\n\nOpen docs/TRACKER.md first.\n',
      };
      const files = new RevealUIContentGenerator().generateRule(rule, ctx);
      expect(files).toHaveLength(1);
      expect(files[0]?.relativePath).toBe('.revealui/content/rules/tracker-first.md');
      expect(files[0]?.content).toContain('Open docs/TRACKER.md first');
    });
  });

  describe('generateCommand', () => {
    it('writes frontmatter markdown under .revealui/content/commands/', () => {
      const cmd: Command = {
        id: 'gate',
        name: 'Gate',
        description: 'Run the quality gate',
        tier: 'oss',
        disableModelInvocation: false,
        content: 'Run lint, typecheck, and tests.',
      };
      const [file] = new RevealUIContentGenerator().generateCommand(cmd, ctx);
      expect(file?.relativePath).toBe('.revealui/content/commands/gate.md');
      expect(file?.content).toContain('description: Run the quality gate');
      expect(file?.content).toContain('Run lint, typecheck, and tests.');
    });
  });

  describe('generateAgent', () => {
    it('writes frontmatter markdown under .revealui/content/agents/', () => {
      const agent: Agent = {
        id: 'reviewer',
        name: 'Reviewer',
        description: 'Reviews code',
        tier: 'oss',
        isolation: 'none',
        tools: ['Read', 'Grep'],
        content: 'You review code for quality.',
      };
      const [file] = new RevealUIContentGenerator().generateAgent(agent, ctx);
      expect(file?.relativePath).toBe('.revealui/content/agents/reviewer.md');
      expect(file?.content).toContain('name: reviewer');
      expect(file?.content).toContain('tools: Read, Grep');
      expect(file?.content).not.toContain('isolation: none');
    });
  });

  describe('generateSkill', () => {
    it('writes SKILL.md under .revealui/content/skills/<id>/', () => {
      const skill: Skill = {
        id: 'tdd',
        name: 'TDD',
        description: 'Test-driven development',
        tier: 'oss',
        disableModelInvocation: false,
        skipFrontmatter: false,
        filePatterns: [],
        bashPatterns: [],
        references: {},
        content: 'Write tests first.',
      };
      const [file] = new RevealUIContentGenerator().generateSkill(skill, ctx);
      expect(file?.relativePath).toBe('.revealui/content/skills/tdd/SKILL.md');
      expect(file?.content).toContain('name: tdd');
      expect(file?.content).toContain('Write tests first.');
    });
  });

  describe('yaml quoting locks the injection-critical characters', () => {
    // Exercises the REAL generator (not a mirrored predicate): if ':' , '\n'
    // or '\r' is ever dropped from YAML_QUOTING_CHARS, the emitted frontmatter
    // goes unquoted and these assertions fail by name. Origin: #2167
    // guardrail-2 review finding 1 (the snapshot only locks ',' and '>').
    const hostile: Array<[label: string, description: string, quoted: string]> = [
      ['colon (key injection)', 'x: y', '"x: y"'],
      ['newline (line injection)', 'a\nb', '"a\\nb"'],
      ['carriage return (break injection)', 'a\rb', '"a\\rb"'],
    ];

    for (const [label, description, quoted] of hostile) {
      it(`quotes a description containing ${label}`, () => {
        const agent: Agent = {
          id: 'hostile',
          name: 'Hostile',
          description,
          tier: 'oss',
          isolation: 'none',
          tools: [],
          content: 'body',
        };
        const [file] = new RevealUIContentGenerator().generateAgent(agent, ctx);
        expect(file?.content).toContain(`description: ${quoted}`);
      });
    }
  });

  describe('generateAll', () => {
    it('emits all content under .revealui/content (manager tree)', () => {
      const manifest = buildManifest();
      const files = generateContent(DEFAULT_CONTENT_GENERATOR_ID, manifest, ctx);
      expect(files.length).toBeGreaterThan(0);
      expect(files.some((f) => f.relativePath === '.revealui/content/rules/tracker-first.md')).toBe(
        true,
      );
      expect(
        files.some((f) => f.relativePath === '.revealui/content/rules/npm-oidc-publish.md'),
      ).toBe(true);
      expect(files.some((f) => f.relativePath === '.revealui/content/rules/versioning.md')).toBe(
        true,
      );
      expect(files.every((f) => f.relativePath.startsWith(`${MANAGER_CONTENT_OUTPUT}/`))).toBe(
        true,
      );
    });
  });
});

// Vendor projections never own or write the manager tree.
describe('Claude third-party projection', () => {
  it('projects shared content to the vendor tree', () => {
    const manifest = buildManifest();
    const canonical = new RevealUIContentGenerator().generateAll(manifest, {
      projectRoot: '/project',
    });
    const vendor = new ClaudeCodeGenerator().generateAll(manifest, { projectRoot: '/project' });
    expect(vendor.map((f) => f.content)).toEqual(canonical.map((f) => f.content));
    expect(vendor.every((f) => f.relativePath.startsWith('.claude/'))).toBe(true);
    expect(canonical.every((f) => f.relativePath.startsWith('.revealui/content/'))).toBe(true);
  });
});
