import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { gateRunnerAgent } from '../content/definitions/agents/gate-runner.js';
import { buildManifest } from '../content/definitions/index.js';
import { agentDispatchRule } from '../content/definitions/rules/agent-dispatch.js';
import { GROK_SPAWN_MAP } from '../content/generators/grok.js';
import { getGenerator, listGenerators } from '../content/index.js';

const manifest = buildManifest();
const context = { projectRoot: '/test' };

describe('agent dispatch contracts', () => {
  it.each(['builder', 'tester', 'docs-sync'])(
    '%s dispatch stays within its report-only authority',
    (id) => {
      const agent = manifest.agents.find((entry) => entry.id === id);
      expect(agent?.content).toMatch(/Do NOT modify (?:source code|any files)/);
      const row = agentDispatchRule.content
        .split('\n')
        .find((line) => line.startsWith(`| \`${id}\` |`));
      expect(row).toBeDefined();
      expect(row).not.toMatch(
        /implementation|Writing test|Updating public docs|writing changelogs|keeping MASTER_PLAN/i,
      );
      expect(row).toMatch(/without changing source|no file or planning edits/);
    },
  );

  it('keeps the editing implementer separate from validation profiles', () => {
    expect(GROK_SPAWN_MAP.find((row) => row.grokType === 'implementer')?.contentAgent).toBeNull();
    expect(agentDispatchRule.content).toContain('explicitly authorized editing agent');
  });

  it.each(listGenerators())('%s exports the corrected profile contracts', (id) => {
    const generator = getGenerator(id);
    if (!generator) throw new Error(`Missing generator: ${id}`);
    const files = generator.generateAll(manifest, context);
    const content = files.map((file) => file.content).join('\n');
    expect(content).not.toContain('Large feature implementation spanning multiple packages');
    expect(content).not.toContain('Writing test suites, achieving coverage targets');
    expect(content).not.toMatch(/Tests are warn-only|Vitest \(warn\)/);
  });
});

describe('materialized policy safety', () => {
  it('keeps committer identity and durable repair policy in owning definitions', () => {
    for (const id of ['revealui-conventions', 'revealui-safety', 'revealui-review']) {
      const skill = manifest.skills.find((entry) => entry.id === id);
      expect(skill?.content).toContain("committer's own verified GitHub noreply identity");
      expect(skill?.content).not.toContain('founder@revealui.com');
    }
    const review = manifest.skills.find((entry) => entry.id === 'revealui-review');
    expect(review?.content).not.toContain('no unregistered hotfix');
    expect(review?.content).toContain('does not authorize a workaround');
  });

  it('does not install retired migration or unsupported snapshot workflows', () => {
    const migration = manifest.skills.find((entry) => entry.id === 'db-migrate');
    expect(migration?.content).not.toContain('**Supabase**');
    expect(migration?.content).not.toContain('Supabase client |');
    expect(migration?.content).toContain('All application persistence goes through');
    const tailwind = manifest.skills.find((entry) => entry.id === 'tailwind-4-docs');
    expect(tailwind?.content).not.toContain('sync_tailwind_docs.py');
    expect(tailwind?.content).toContain(
      'report the missing assets to the owning content distribution maintainer',
    );
  });

  it('preserves persistence, capability, and error disclosure review boundaries', () => {
    const reviewer = manifest.agents.find((entry) => entry.id === 'security-reviewer');
    expect(reviewer?.content).not.toContain('**Dual-DB**');
    expect(reviewer?.content).toContain('current owning entitlement middleware');
    expect(reviewer?.content).toContain('Free local AI have different grants');
    expect(reviewer?.content).toContain('error responses do not leak');
    for (const id of ['revealui-db', 'revealui-safety']) {
      expect(manifest.skills.find((entry) => entry.id === id)?.content).toContain(
        'Application persistence goes through',
      );
    }
  });
});

describe('gate guidance agrees with enforcement', () => {
  it('documents blocking tests and serial phase 3 from the owning gate', () => {
    const source = readFileSync(
      new URL('../../../../scripts/gates/ci-gate.ts', import.meta.url),
      'utf8',
    );
    const ast = ts.createSourceFile('ci-gate.ts', source, ts.ScriptTarget.Latest, true);
    const testChecks: ts.ObjectLiteralExpression[] = [];
    const phaseCalls: string[] = [];
    const phaseChecks: string[] = [];
    function visit(node: ts.Node): void {
      if (
        ts.isObjectLiteralExpression(node) &&
        node.properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            property.name.getText(ast) === 'name' &&
            ts.isStringLiteral(property.initializer) &&
            property.initializer.text === 'Tests',
        )
      ) {
        testChecks.push(node);
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(ast) === 'phase3Checks' &&
        node.initializer &&
        ts.isArrayLiteralExpression(node.initializer)
      ) {
        phaseChecks.push(...node.initializer.elements.map((element) => element.getText(ast)));
      }
      if (
        ts.isCallExpression(node) &&
        node.arguments.some((argument) => argument.getText(ast) === 'phase3Checks')
      ) {
        phaseCalls.push(node.expression.getText(ast));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(testChecks).toHaveLength(1);
    expect(
      testChecks[0]?.properties.some((property) => property.name?.getText(ast) === 'warnOnly'),
    ).toBe(false);
    expect(phaseCalls).toEqual(['runPhaseSerial']);
    expect(phaseChecks).toEqual(['...testCheck', '...buildCheck', '...mirrorCheck']);
    expect(gateRunnerAgent.content).toMatch(/serial, tests first/);
    expect(gateRunnerAgent.content).toMatch(/tests,.*hard fail/);
    expect(gateRunnerAgent.content).not.toMatch(/Tests are warn-only|Vitest \(warn\)/);
  });
});
