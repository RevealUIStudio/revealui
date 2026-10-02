/**
 * Rules-lockstep gate unit tests. Exercise the pure verification core against
 * temp-dir fixtures (no git repo needed: tracked files are injected), covering
 * the pass case, local-edit drift, missing files, leftover symlinks, strays,
 * and malformed manifests.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Manifest, sha256OfFile, verifyLockstep } from '../rules-lockstep.js';

type ContentModule = typeof import('../../../packages/harnesses/src/content/index.js');
type ManagerModule = typeof import('../../../packages/harnesses/src/manager/index.js');
const require = createRequire(import.meta.url);
const resolver = require('../manager-resolver.cjs') as {
  resolveContentModule: () => ContentModule | null;
  resolveManagerModule: () => ManagerModule | null;
};
const contentModule = resolver.resolveContentModule();
const managerModule = resolver.resolveManagerModule();
if (contentModule === null || managerModule === null) {
  throw new Error(
    'Lockstep fixtures require the maintained built harnesses content and manager modules.',
  );
}
const { writeManagerAdapterContent } = contentModule;
const { ManagerSchema, materializeManager } = managerModule;

let root: string;

function writeRule(rel: string, content: string): string {
  const abs = path.join(root, '.claude', rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function manifestFor(files: Record<string, string>): Manifest {
  const entries: Record<string, { source: string; sha256: string }> = {};
  for (const [rel, _content] of Object.entries(files)) {
    entries[rel] = {
      source: `profiles/revealui/claude/${rel}`,
      sha256: sha256OfFile(path.join(root, '.claude', rel)),
    };
  }
  return { mode: 'copy', editor: 'claude', profiles: ['revealfleet', 'revealui'], files: entries };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'rules-lockstep-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('verifyLockstep', () => {
  it('passes when every copy matches the manifest and no strays exist', () => {
    writeRule('rules/git.md', '# Git Conventions\n');
    writeRule('agents/project-reviewer.md', '# Builder\n');
    const manifest = manifestFor({
      'rules/git.md': '',
      'agents/project-reviewer.md': '',
    });
    const tracked = ['.claude/rules/git.md', '.claude/agents/project-reviewer.md'];
    expect(verifyLockstep(root, manifest, tracked)).toEqual([]);
  });

  it('flags a locally edited copy (hash mismatch)', () => {
    writeRule('rules/git.md', '# Git Conventions\n');
    const manifest = manifestFor({ 'rules/git.md': '' });
    writeRule('rules/git.md', '# Git Conventions\n\nHand edit.\n');
    const problems = verifyLockstep(root, manifest, ['.claude/rules/git.md']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('.claude/rules/git.md');
    expect(problems[0]).toContain('differs from the manifest');
  });

  it('flags a manifest entry missing on disk', () => {
    writeRule('rules/git.md', '# Git Conventions\n');
    const manifest = manifestFor({ 'rules/git.md': '' });
    rmSync(path.join(root, '.claude', 'rules', 'git.md'));
    const problems = verifyLockstep(root, manifest, []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('missing on disk');
  });

  it('flags a leftover symlink where a copy should be', () => {
    const target = path.join(root, 'profile-source.md');
    writeFileSync(target, '# Source\n');
    const manifest: Manifest = {
      mode: 'copy',
      editor: 'claude',
      profiles: ['revealui'],
      files: {
        'rules/linked.md': {
          source: 'profiles/revealui/claude/rules/linked.md',
          sha256: sha256OfFile(target),
        },
      },
    };
    mkdirSync(path.join(root, '.claude', 'rules'), { recursive: true });
    symlinkSync(target, path.join(root, '.claude', 'rules', 'linked.md'));
    const problems = verifyLockstep(root, manifest, ['.claude/rules/linked.md']);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('still a symlink');
  });

  it('flags a tracked stray that is not in the manifest', () => {
    writeRule('rules/git.md', '# Git Conventions\n');
    const manifest = manifestFor({ 'rules/git.md': '' });
    const tracked = ['.claude/rules/git.md', '.claude/rules/hand-added.md'];
    const problems = verifyLockstep(root, manifest, tracked);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('hand-added.md');
    expect(problems[0]).toContain('not in the manifest');
  });

  it('keeps custom commands subject to RevCon hash and stray checks', () => {
    writeRule('commands/project-status.md', 'Original custom command.');
    const manifest = manifestFor({ 'commands/project-status.md': '' });
    expect(verifyLockstep(root, manifest, ['.claude/commands/project-status.md'])).toEqual([]);
    writeRule('commands/project-status.md', 'Hand-edited custom command.');
    const problems = verifyLockstep(root, manifest, [
      '.claude/commands/project-status.md',
      '.claude/commands/hand-added.md',
    ]);
    expect(problems.some((problem) => problem.includes('differs from the manifest'))).toBe(true);
    expect(
      problems.some(
        (problem) => problem.includes('hand-added.md') && problem.includes('not in the manifest'),
      ),
    ).toBe(true);
  });

  it('rejects a manifest whose mode is not copy', () => {
    const manifest = { mode: 'symlink', editor: 'claude', profiles: [], files: {} } as Manifest;
    const problems = verifyLockstep(root, manifest, []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('malformed');
  });

  function materialize(adapters = ['claude-code'], contentRoot = 'content'): void {
    materializeManager(root, {
      config: ManagerSchema.parse({
        contentRoot,
        adapters: adapters.map((id) => ({ id })),
      }),
    });
    writeManagerAdapterContent(root);
  }

  it('definition-owned rules, agents, skills and commands override stale RevCon hashes', () => {
    materialize();
    const files = [
      'rules/biome.md',
      'agents/builder.md',
      'skills/db-migrate/SKILL.md',
      'commands/gate.md',
    ];
    const manifest: Manifest = {
      mode: 'copy',
      editor: 'claude',
      profiles: ['revealui'],
      files: Object.fromEntries(
        files.map((rel) => [
          rel,
          {
            source: `profiles/revealui/claude/${rel}`,
            sha256: 'deadbeef',
          },
        ]),
      ),
    };
    expect(
      verifyLockstep(
        root,
        manifest,
        files.map((rel) => `.claude/${rel}`),
      ),
    ).toEqual([]);
    writeRule('agents/builder.md', 'Stale builder.');
    expect(
      verifyLockstep(root, manifest, ['.claude/agents/builder.md']).some((problem) =>
        problem.includes('dual drift'),
      ),
    ).toBe(true);
  });

  it('does not classify canonical mirrors absent from the RevCon manifest as strays', () => {
    materialize();
    writeRule('rules/git.md', '# Git\n');
    const tracked = [
      '.claude/rules/git.md',
      '.claude/rules/code-over-docs.md',
      '.claude/agents/docs-sync.md',
      '.claude/skills/preflight/SKILL.md',
    ];
    expect(verifyLockstep(root, manifestFor({ 'rules/git.md': '' }), tracked)).toEqual([]);
  });

  it('rejects equally stale native and vendor copies against canonical definitions', () => {
    materialize();
    writeRule('skills/db-migrate/SKILL.md', 'Same stale body.');
    writeFileSync(
      path.join(root, '.revealui/content/skills/db-migrate/SKILL.md'),
      'Same stale body.',
    );
    expect(
      verifyLockstep(root, manifestFor({}), ['.claude/skills/db-migrate/SKILL.md']).some(
        (problem) => problem.includes('definition drift'),
      ),
    ).toBe(true);
  });

  it('honors the configured native content root', () => {
    materialize(['claude-code'], 'policy');
    expect(verifyLockstep(root, manifestFor({}), ['.claude/agents/builder.md'])).toEqual([]);
    writeFileSync(path.join(root, '.revealui/policy/agents/builder.md'), 'Stale native body.');
    expect(
      verifyLockstep(root, manifestFor({}), ['.claude/agents/builder.md']).some((problem) =>
        problem.includes('.revealui/policy/'),
      ),
    ).toBe(true);
  });

  it('does not allow arbitrary native file existence or injected IDs to authorize exemptions', () => {
    materialize();
    writeRule('rules/custom.md', 'Original.');
    const manifest = manifestFor({ 'rules/custom.md': '' });
    writeRule('rules/custom.md', 'Hand edit.');
    writeFileSync(path.join(root, '.revealui/content/rules/custom.md'), 'Hand edit.');
    const problems = verifyLockstep(
      root,
      manifest,
      ['.claude/rules/custom.md'],
      new Set(['custom']),
    );
    expect(problems.some((problem) => problem.includes('differs from the manifest'))).toBe(true);
  });

  it('validates native-only managers without a vendor RevCon manifest', () => {
    materialize([]);
    expect(verifyLockstep(root, null, [])).toEqual([]);
    writeFileSync(path.join(root, '.revealui/content/agents/builder.md'), 'Stale native body.');
    expect(
      verifyLockstep(root, null, []).some((problem) => problem.includes('definition drift')),
    ).toBe(true);
  });

  it('rejects canonical projection symlinks even without a RevCon manifest', () => {
    materialize();
    const projection = path.join(root, '.claude/agents/builder.md');
    rmSync(projection);
    symlinkSync(path.join(root, '.revealui/content/agents/builder.md'), projection);
    const problems = verifyLockstep(root, null, ['.claude/agents/builder.md']);
    expect(problems.some((problem) => problem.includes('still a symlink'))).toBe(true);
    expect(problems.some((problem) => problem.includes('dual drift'))).toBe(false);
  });

  it('still requires a RevCon manifest for unconfigured vendor tracked files', () => {
    materialize([]);
    writeRule('agents/builder.md', 'Unconfigured vendor file.');
    const problems = verifyLockstep(root, null, ['.claude/agents/builder.md']);
    expect(problems.some((problem) => problem.includes('RevCon-owned tracked files'))).toBe(true);
    expect(
      verifyLockstep(root, manifestFor({ 'agents/builder.md': '' }), ['.claude/agents/builder.md']),
    ).toEqual([]);
  });
});
