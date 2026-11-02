import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillCatalogEntry } from '../content/skill-catalog.js';
import {
  buildSkillInvokeRequest,
  classifySkillInvokeFailure,
  extractSkillInvokeText,
  extractSkillInvokeToolCalls,
  mapNativeToolsToCodingInclude,
  nativeWorkflowToolDefinitions,
  PHASE_C_INFERENCE_SNAP,
  parseNativeWorkflowTools,
  parseSkillInvokeTimeoutOverride,
  resolveNativeWorkflowSkillId,
  SKILL_INVOKE_DECODE_BUDGET_MS,
  SKILL_INVOKE_MAX_COMPLETION_TOKENS,
  SKILL_INVOKE_MIN_TIMEOUT_MS,
  SKILL_INVOKE_MS_PER_PROMPT_TOKEN,
  skillInvokeCompletionBody,
  skillInvokeTimeoutMs,
} from '../content/skill-invoke.js';
import { runNativeSkillInvoke } from '../content/skill-invoke-runtime.js';

function entry(id: string, dir: string): SkillCatalogEntry {
  const path = join(dir, 'SKILL.md');
  writeFileSync(
    path,
    `---
name: ${id}
description: fixture
---
# ${id} body
`,
  );
  return { id, name: id, description: 'fixture', path, source: 'revskills' };
}

describe('skill invoke (GAP-293 Phase C)', () => {
  it('accepts only canonical native workflow ids', () => {
    expect(resolveNativeWorkflowSkillId('doctor')).toBeNull();
    expect(resolveNativeWorkflowSkillId('recover')).toBeNull();
    expect(resolveNativeWorkflowSkillId('checkpoint')).toBeNull();
    expect(resolveNativeWorkflowSkillId('revealui-doctor')).toBe('revealui-doctor');
    expect(resolveNativeWorkflowSkillId('revealui-checkpoint')).toBe('revealui-checkpoint');
    expect(resolveNativeWorkflowSkillId('lint')).toBeNull();
  });

  it('rejects skills outside the native allowlist', () => {
    const result = buildSkillInvokeRequest('preflight', []);
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error).toContain('allowlist');
  });

  it('binds the product default snap and does not claim execution', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-inv-'));
    mkdirSync(dir, { recursive: true });
    const catalog = [entry('revealui-doctor', dir)];
    const result = buildSkillInvokeRequest('revealui-doctor', catalog);
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.model).toBe(PHASE_C_INFERENCE_SNAP);
    expect(result.model).toBe('gemma3');
    expect(result.system).toContain('# revealui-doctor body');
    expect(result.allowedTools).toEqual([]);
    expect(result.user).toContain('cannot execute tools');
  });

  it('parses SKILL.md allowed-tools and puts them on the completion body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-tools-'));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'SKILL.md');
    writeFileSync(
      path,
      `---
name: revealui-doctor
description: fixture
allowed-tools: Read, Glob, Grep
---
# body
`,
    );
    const result = buildSkillInvokeRequest('revealui-doctor', [
      { id: 'revealui-doctor', name: 'Doc', description: 'd', path, source: 'revskills' },
    ]);
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(result.user).toContain('Use the provided tools');
    const body = skillInvokeCompletionBody(
      [
        { role: 'system', content: result.system },
        { role: 'user', content: result.user },
      ],
      result.allowedTools,
    );
    expect(body.max_tokens).toBe(SKILL_INVOKE_MAX_COMPLETION_TOKENS);
    expect(body.tool_choice).toBe('auto');
    expect(body.tools?.map((t) => t.function.name)).toEqual(['Read', 'Glob', 'Grep']);
  });

  it('extracts OpenAI tool_calls and drops unknown tool names from the allowlist parser', () => {
    expect(mapNativeToolsToCodingInclude(['Read', 'Glob'])).toEqual(['file_read', 'file_glob']);
    expect(parseNativeWorkflowTools(['Read', 'Read'])).toEqual(['Read']);
    expect(() => parseNativeWorkflowTools(['Read', 'Write'])).toThrow(
      'Unsupported native workflow tool',
    );
    expect(() => parseNativeWorkflowTools(['Bash'])).toThrow('Unsupported native workflow tool');
    expect(nativeWorkflowToolDefinitions(['Read']).length).toBe(1);
    expect(
      extractSkillInvokeToolCalls({
        choices: [
          {
            message: {
              content: '',
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'Read', arguments: '{"path":"a"}' },
                },
              ],
            },
          },
        ],
      }),
    ).toEqual([{ id: 'c1', name: 'Read', arguments: '{"path":"a"}' }]);
  });

  it('prefers message.content and falls back to reasoning_content', () => {
    expect(
      extractSkillInvokeText({
        choices: [{ message: { content: 'report', reasoning_content: 'think' } }],
      }),
    ).toBe('report');
    expect(
      extractSkillInvokeText({
        choices: [{ message: { content: '  ', reasoning_content: 'think' } }],
      }),
    ).toBe('think');
    expect(extractSkillInvokeText({ choices: [{ message: {} }] })).toBe('');
  });

  it('sizes timeout from prompt length and honors a positive override', () => {
    const system = 'x'.repeat(4000);
    const user = 'y'.repeat(200);
    const tokens = Math.ceil((system.length + user.length) / 4);
    expect(skillInvokeTimeoutMs(system, user)).toBe(
      tokens * SKILL_INVOKE_MS_PER_PROMPT_TOKEN + SKILL_INVOKE_DECODE_BUDGET_MS,
    );
    expect(skillInvokeTimeoutMs('', '')).toBe(SKILL_INVOKE_MIN_TIMEOUT_MS);
    expect(skillInvokeTimeoutMs(system, user, 90_000)).toBe(90_000);
    expect(parseSkillInvokeTimeoutOverride('45000')).toBe(45_000);
    expect(parseSkillInvokeTimeoutOverride('nope')).toBeNull();
  });

  it('classifies timeout vs connect failures', () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    expect(classifySkillInvokeFailure(timeout)).toBe('timeout');
    expect(classifySkillInvokeFailure(new Error('fetch failed'))).toBe('connect');
    expect(classifySkillInvokeFailure(new Error('boom'))).toBe('other');
  });
});

describe('skill suitability contract', () => {
  it('refuses execution without assessment before loading a model or tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-unassessed-'));
    const result = await runNativeSkillInvoke({
      skillId: 'revealui-doctor',
      catalog: [entry('revealui-doctor', dir)],
      projectRoot: dir,
    });
    expect(result.ran).toBe(false);
    expect(result.executionStatus).toBe('not-started');
    expect(result.toolsCompleted).toBe(0);
    expect(result.error).toContain('Assess the skill');
  });
  it.each([null, {}, { verdict: 'unknown' }, { limitations: null }])(
    'returns a diagnostic for malformed assessment %j',
    (assessment) => {
      const dir = mkdtempSync(join(tmpdir(), 'skill-malformed-'));
      expect(
        buildSkillInvokeRequest('revealui-doctor', [entry('revealui-doctor', dir)], assessment),
      ).toHaveProperty('error');
    },
  );

  it('rejects missing destination inputs, unapproved tools, and changed skill content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-assessment-'));
    const skill = entry('revealui-doctor', dir);
    const prepared = buildSkillInvokeRequest('revealui-doctor', [skill]);
    if ('error' in prepared) throw new Error(prepared.error);
    expect(prepared.suitability).toBe('unverified');
    const assessment = {
      skillSha256: prepared.skillSha256,
      desiredResult: 'Diagnostic report',
      outputDestination: 'local response',
      inputsVerified: true,
      verdict: 'suitable' as const,
      limitations: [],
      authorizedTools: [],
    };
    expect(buildSkillInvokeRequest('revealui-doctor', [skill], assessment)).toHaveProperty(
      'suitability',
      'assessed',
    );
    expect(
      buildSkillInvokeRequest('revealui-doctor', [skill], { ...assessment, outputDestination: '' }),
    ).toHaveProperty('error');
    expect(
      buildSkillInvokeRequest('revealui-doctor', [skill], { ...assessment, inputsVerified: false }),
    ).toHaveProperty('error');
    expect(
      buildSkillInvokeRequest('revealui-doctor', [skill], { ...assessment, verdict: 'unsuitable' }),
    ).toHaveProperty('error');
    expect(
      buildSkillInvokeRequest('revealui-doctor', [skill], { ...assessment, verdict: 'partial' }),
    ).toHaveProperty('error');
    expect(
      buildSkillInvokeRequest('revealui-doctor', [skill], {
        ...assessment,
        verdict: 'partial',
        limitations: ['Referenced resources need separate review'],
      }),
    ).toHaveProperty('suitability', 'assessed');
    writeFileSync(skill.path, '---\nname: doctor\nallowed-tools: Read\n---\nChanged instructions');
    expect(buildSkillInvokeRequest('revealui-doctor', [skill], assessment)).toHaveProperty('error');
    const changed = buildSkillInvokeRequest('revealui-doctor', [skill]);
    if ('error' in changed) throw new Error(changed.error);
    expect(
      buildSkillInvokeRequest('revealui-doctor', [skill], {
        ...assessment,
        skillSha256: changed.skillSha256,
      }),
    ).toHaveProperty('error');
  });
});
