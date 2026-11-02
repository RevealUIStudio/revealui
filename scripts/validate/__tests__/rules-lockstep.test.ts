/**
 * Rules-lockstep gate unit tests. Exercise the pure verification core against
 * temp-dir fixtures (no git repo needed: tracked files are injected), covering
 * the pass case, local-edit drift, missing files, leftover symlinks, strays,
 * and malformed manifests.
 */

import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Manifest, main, sha256OfFile, verifyLockstep } from '../rules-lockstep.js';

const { loadManager, ManagerSchema, materializeManager, writeManager } = await import(
  '@revealui/harnesses/manager'
);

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
  vi.doUnmock('@revealui/harnesses/manager');
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('native selection in the maintained gate', () => {
  function nativeProject() {
    materializeManager(root, { config: ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }) });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  }

  function rejectVendorReads() {
    for (const method of ['readFileSync', 'lstatSync', 'readdirSync', 'existsSync'] as const) {
      const original = fs[method];
      vi.spyOn(fs, method).mockImplementation((...args: unknown[]) => {
        const target = String(args[0]);
        if (target.startsWith(path.join(root, '.claude'))) {
          throw new Error('Unselected vendor accessed');
        }
        return Reflect.apply(original, fs, args);
      });
    }
  }

  it('validates native output with vendor homes absent or poisoned without accessing them', async () => {
    nativeProject();
    expect(await main(root)).toBe(0);
    symlinkSync('/unavailable-synthetic-vendor-home', path.join(root, '.claude'));
    rejectVendorReads();
    expect(await main(root)).toBe(0);
  });

  it.each(['missing', 'malformed', 'unsupported', 'pending'])(
    'denies %s manager state before any vendor read',
    async (state) => {
      nativeProject();
      const manager = path.join(root, '.revealui/manager.json');
      if (state === 'missing') rmSync(manager);
      if (state === 'malformed') writeFileSync(manager, '{invalid');
      if (state === 'unsupported') {
        writeFileSync(manager, JSON.stringify({ ...loadManager(root), unsupported: true }));
      }
      if (state === 'pending') {
        const config = loadManager(root);
        config.adapters.push({ id: 'claude-code', rank: 'equal', projectTree: null });
        config.publication = { planSha256: '0'.repeat(64), previous: {} };
        writeManager(root, config);
      }
      rejectVendorReads();
      expect(await main(root)).toBe(1);
    },
  );

  it('does not accept exact content after its persisted owner record is removed', async () => {
    nativeProject();
    const config = loadManager(root);
    delete config.generatedFiles['.revealui/content/agents/builder.md'];
    writeManager(root, config);
    rejectVendorReads();
    expect(await main(root)).toBe(1);
  });

  it('fails without the optional manager package before reading vendor state', async () => {
    nativeProject();
    rejectVendorReads();
    vi.doMock('@revealui/harnesses/manager', () => {
      throw new Error('Synthetic optional package unavailable');
    });
    expect(await main(root)).toBe(1);
  });
});

describe('verifyLockstep', () => {
  it('passes when every copy matches the manifest and no strays exist', () => {
    writeRule('rules/git.md', '# Git Conventions\n');
    writeRule('agents/builder.md', '# Builder\n');
    const manifest = manifestFor({
      'rules/git.md': '',
      'agents/builder.md': '',
    });
    const tracked = ['.claude/rules/git.md', '.claude/agents/builder.md'];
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

  it('rejects a manifest whose mode is not copy', () => {
    const manifest = { mode: 'symlink', editor: 'claude', profiles: [], files: {} } as Manifest;
    const problems = verifyLockstep(root, manifest, []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('malformed');
  });

  it('definition-owned Claude rules must match content (not revcon hash)', () => {
    const body = '# Biome\nfrom definitions\n';
    writeRule('rules/biome.md', body);
    mkdirSync(path.join(root, '.revealui', 'content', 'rules'), { recursive: true });
    writeFileSync(path.join(root, '.revealui', 'content', 'rules', 'biome.md'), body);
    // Manifest still has a stale revcon hash for biome.
    const manifest: Manifest = {
      mode: 'copy',
      editor: 'claude',
      profiles: ['revealui'],
      files: {
        'rules/biome.md': {
          source: 'profiles/revealui/claude/rules/biome.md',
          sha256: 'deadbeef',
        },
      },
    };
    const defIds = new Set(['biome']);
    expect(verifyLockstep(root, manifest, ['.claude/rules/biome.md'], defIds)).toEqual([]);

    writeRule('rules/biome.md', `${body}\ndrift\n`);
    const drifted = verifyLockstep(root, manifest, ['.claude/rules/biome.md'], defIds);
    expect(drifted.some((p) => p.includes('dual drift'))).toBe(true);
  });

  it('definition mirrors not in the revcon manifest are not strays when they match content', () => {
    const body = '# Code over docs\n';
    writeRule('rules/code-over-docs.md', body);
    mkdirSync(path.join(root, '.revealui', 'content', 'rules'), { recursive: true });
    writeFileSync(path.join(root, '.revealui', 'content', 'rules', 'code-over-docs.md'), body);
    writeRule('rules/git.md', '# Git\n');
    const manifest = manifestFor({ 'rules/git.md': '' });
    const defIds = new Set(['code-over-docs']);
    const tracked = ['.claude/rules/git.md', '.claude/rules/code-over-docs.md'];
    expect(verifyLockstep(root, manifest, tracked, defIds)).toEqual([]);
  });
});
