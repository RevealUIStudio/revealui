import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildManifest,
  MANAGER_MATERIALIZE_GENERATORS,
  writeManagerAdapterContent,
} from '../content/index.js';
import {
  checkManager,
  loadManager,
  ManagerSchema,
  materializeManager,
  writeManager,
} from '../manager/index.js';

describe('project manager (.revealui)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true });
    }
    dirs.length = 0;
  });

  function tempProject(): string {
    const d = mkdtempSync(join(tmpdir(), 'revealui-manager-'));
    dirs.push(d);
    return d;
  }

  it('parses default manager config', () => {
    const cfg = ManagerSchema.parse({});
    expect(cfg.version).toBe(1);
    expect(cfg.contentRoot).toBe('content');
    expect(cfg.adapters.some((a) => a.id === 'codex' && a.rank === 'equal')).toBe(true);
    expect(cfg.adapters.some((a) => a.id === 'revdev' && a.projectTree === null)).toBe(true);
    expect(cfg.adapters.some((a) => a.id === 'grok')).toBe(false);
    expect(cfg.adapters.every((a) => a.rank === 'equal')).toBe(true);
  });

  it('materialize writes manager.json and equal adapter stubs', () => {
    const root = tempProject();
    const result = materializeManager(root, {
      config: ManagerSchema.parse({
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'revdev' },
        ],
      }),
    });
    expect(result.managerPath).toContain('.revealui/manager.json');
    const cfg = loadManager(root);
    expect(cfg.version).toBe(1);
    const stub = readFileSync(join(root, '.claude/rules/00-revealui-manager.md'), 'utf-8');
    expect(stub).toContain('.revealui/manager.json');
    expect(stub).toContain('equal');
    expect(result.stubs.length).toBeGreaterThanOrEqual(3);
    expect(result.stubs).toContain('.claude/settings.json');
    expect(result.stubs).toContain('.grok/config.toml');
    const claudeMcp = JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf-8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(claudeMcp.mcpServers['knowledge-graph']).toEqual({
      command: 'revealui-mcp',
      args: ['knowledge-graph'],
    });
    const grokToml = readFileSync(join(root, '.grok/config.toml'), 'utf-8');
    expect(grokToml).toContain('[mcp_servers.knowledge-graph]');
    expect(grokToml).toContain('command = "revealui-mcp"');
    const cursorStub = readFileSync(join(root, '.cursor/revealui-manager.md'), 'utf-8');
    expect(cursorStub).toContain('.revealui/content/');
    expect(cursorStub).toContain('Equal');
    const opencodeStub = readFileSync(join(root, '.opencode/revealui-manager.md'), 'utf-8');
    expect(opencodeStub).toContain('.revealui/manager.json');
    expect(opencodeStub).toContain('equal');
    const revdevStub = readFileSync(join(root, '.revealui/adapters/revdev.md'), 'utf-8');
    expect(revdevStub).toContain('.revealui/content/');
    expect(revdevStub).toContain('Do not create');
    expect(revdevStub).toContain('equal adapter');
  });

  it('materialize emits Grok peer SessionStart/SessionEnd control-layer hooks', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    const grokMd = readFileSync(join(root, '.revealui/adapters/grok.md'), 'utf-8');
    expect(grokMd).toContain('session-start.json');
    expect(grokMd).toContain('revealui-harnesses hotfix check');
    expect(grokMd).toContain('revealui-harnesses tmpscript check');
    expect(grokMd).not.toContain('hotfix-check.js');
    expect(grokMd).not.toContain('tmpscript-check.js');
    expect(grokMd).toContain('Do not invent a second hotfix registry');
    expect(grokMd).toContain('rfg');
    expect(grokMd).toContain('.grok/commands/');
    expect(grokMd).toContain('RevKit deploys');
    expect(grokMd).not.toContain('mkdir -p ~/.grok/hooks');
    const materializeSrc = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../manager/materialize.ts'),
      'utf-8',
    );
    expect(materializeSrc).not.toContain("homedir(), '.grok'");

    const start = JSON.parse(
      readFileSync(join(root, '.revealui/adapters/grok/hooks/session-start.json'), 'utf-8'),
    ) as { hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> } };
    const startCmds = start.hooks.SessionStart.flatMap((g) => g.hooks.map((h) => h.command));
    expect(startCmds.some((c) => c.includes('session-start-fleet.js'))).toBe(true);
    expect(startCmds.every((c) => !c.includes('"$HOME/revealfleet/.jv'))).toBe(true);
    expect(startCmds.some((c) => c.includes('CURRENT-HANDOFF'))).toBe(true);
    expect(startCmds.some((c) => c.includes('/pickup'))).toBe(true);
    expect(startCmds.some((c) => c.includes('hotfix check'))).toBe(true);
    expect(startCmds.some((c) => c.includes('tmpscript check'))).toBe(true);
    expect(startCmds.every((c) => !c.includes('.claude/hooks'))).toBe(true);
    expect(startCmds.some((c) => c.includes('session adapter grok'))).toBe(true);
    expect(startCmds.some((c) => c.includes('session register'))).toBe(true);
    expect(grokMd).toContain('session adapter grok');

    const end = JSON.parse(
      readFileSync(join(root, '.revealui/adapters/grok/hooks/session-end.json'), 'utf-8'),
    ) as { hooks: { SessionEnd: Array<{ hooks: Array<{ command: string }> }> } };
    const endCmds = end.hooks.SessionEnd.flatMap((g) => g.hooks.map((h) => h.command));
    expect(endCmds.some((c) => c.includes('hotfix check'))).toBe(true);
    expect(endCmds.some((c) => c.includes('tmpscript check'))).toBe(true);
    expect(endCmds.every((c) => !c.includes('.claude/hooks'))).toBe(true);
    expect(endCmds.some((c) => c.includes('session end'))).toBe(true);
    expect(endCmds.some((c) => c.includes('session-end-fleet.js'))).toBe(true);

    const pre = JSON.parse(
      readFileSync(join(root, '.revealui/adapters/grok/hooks/pre-tool.json'), 'utf-8'),
    ) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    const preCmds = pre.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
    expect(preCmds.some((c) => c.includes('public-security-comment-pretool.cjs'))).toBe(true);
    expect(preCmds.some((c) => c.includes('|| true'))).toBe(false);

    const cap = JSON.parse(
      readFileSync(join(root, '.revealui/adapters/grok/hooks/cap-tool-output.json'), 'utf-8'),
    ) as {
      hooks: {
        PostToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      };
    };
    expect(cap.hooks.PostToolUse[0]?.matcher).toBe('grep|run_terminal_command');
    expect(cap.hooks.PostToolUse[0]?.hooks[0]?.command).toContain('cap-tool-output.js');

    const budget = JSON.parse(
      readFileSync(join(root, '.revealui/adapters/grok/token-budget.json'), 'utf-8'),
    ) as {
      compactionAtTokens: number;
      autoCompactThresholdPercent: number;
      snapshotGateTokens: number;
      contextWindowTokens: number;
    };
    expect(budget.compactionAtTokens).toBe(160_000);
    expect(budget.contextWindowTokens).toBe(500_000);
    expect(budget.autoCompactThresholdPercent).toBe(32);
    expect(budget.snapshotGateTokens).toBe(120_000);
    expect(grokMd).toContain('cap-tool-output.json');
    expect(grokMd).toContain('token-budget.json');
  });

  it('materialization records harness rule ownership and preserves profile entries', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    const profileEntry = {
      source: 'profiles/revealfleet/claude/rules/git.md',
      sha256: 'a'.repeat(64),
    };
    const ledgerPath = join(root, '.claude/.revcon-manifest.json');
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        mode: 'copy',
        editor: 'claude',
        profiles: ['revealfleet'],
        files: { 'rules/git.md': profileEntry, 'rules/biome.md': profileEntry },
      }),
    );
    writeManagerAdapterContent(root);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    expect(ledger.files['rules/git.md']).toEqual(profileEntry);
    expect(ledger.files['rules/biome.md'].source).toBe('harnesses:rules/biome.md');
    const first = readFileSync(ledgerPath, 'utf8');
    writeManagerAdapterContent(root);
    expect(readFileSync(ledgerPath, 'utf8')).toBe(first);
    writeFileSync(ledgerPath, '{invalid');
    const body = readFileSync(join(root, '.claude/rules/biome.md'), 'utf8');
    expect(() => writeManagerAdapterContent(root)).toThrow();
    expect(readFileSync(join(root, '.claude/rules/biome.md'), 'utf8')).toBe(body);
  });

  it('writeManagerAdapterContent emits manager content + cursor hooks + opencode surfaces', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    const written = writeManagerAdapterContent(root);
    expect(MANAGER_MATERIALIZE_GENERATORS).toEqual(['revealui', 'cursor', 'opencode', 'grok']);
    expect(written.byGenerator.revealui).toBeGreaterThan(0);
    expect(written.byGenerator.cursor).toBe(1);
    expect(written.byGenerator.opencode).toBeGreaterThan(0);
    expect(written.byGenerator.grok).toBeGreaterThan(0);
    const generatorTotal =
      written.byGenerator.revealui +
      written.byGenerator.cursor +
      written.byGenerator.opencode +
      written.byGenerator.grok;
    // GAP-421 phase 2: definition rules also mirrored under .claude/rules/
    expect(written.claudeRuleMirrors.length).toBeGreaterThan(0);
    expect(written.total).toBe(
      generatorTotal +
        written.claudeRuleMirrors.length +
        written.codexPaths.length +
        written.setupPaths.length +
        1,
    );

    const hooks = JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf-8')) as {
      version: number;
      hooks: Record<string, Array<{ command: string; type: string }>>;
    };
    expect(hooks.version).toBe(1);
    expect(hooks.hooks.sessionStart?.[0]?.command).toContain('session adapter cursor');
    expect(hooks.hooks.sessionStart?.[1]?.command).toContain('revealui-harnesses hook cursor');

    // Manager content (claude-code generator) still lands under .revealui/content
    const contentRule = readFileSync(
      join(root, '.revealui/content/rules/code-over-docs.md'),
      'utf-8',
    );
    expect(contentRule.length).toBeGreaterThan(20);

    // Phase 2: Claude load path matches content for definition rules
    const claudeRule = readFileSync(join(root, '.claude/rules/code-over-docs.md'), 'utf-8');
    expect(claudeRule).toBe(contentRule);

    // OpenCode gets at least one agent or command under .opencode
    const opencodePaths = written.paths.filter((p) => p.startsWith('.opencode/'));
    expect(opencodePaths.length).toBeGreaterThan(0);

    const grokRule = readFileSync(join(root, '.grok/rules/code-over-docs.md'), 'utf-8');
    expect(grokRule).toBe(contentRule);
    expect(written.paths.some((p) => p === '.grok/rules/00-spawn-map.md')).toBe(true);
    expect(written.paths.some((p) => p === '.grok/rules/00-revealui-manager.md')).toBe(true);
    expect(written.paths.some((p) => p === '.grok/commands/gate.md')).toBe(true);
    const grokGate = readFileSync(join(root, '.grok/commands/gate.md'), 'utf-8');
    expect(grokGate).toContain('disable-model-invocation: true');
    expect(grokGate).toContain('pnpm gate');
    const grokManager = readFileSync(join(root, '.grok/rules/00-revealui-manager.md'), 'utf-8');
    expect(grokManager).toContain('Do not author policy there');
    expect(grokManager).not.toContain('revealfleet/.jv');

    const check = checkManager(root);
    expect(check.ok).toBe(true);
    expect(check.warnings.filter((w) => w.includes('cursor') || w.includes('opencode'))).toEqual(
      [],
    );
  });

  it('checkManager fails when .claude/rules dual drifts from content (GAP-421 phase 2)', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    writeManagerAdapterContent(root);
    expect(checkManager(root).ok).toBe(true);

    const dual = join(root, '.claude/rules/code-over-docs.md');
    writeFileSync(dual, `${readFileSync(dual, 'utf-8')}\n// dual drift\n`, 'utf-8');
    const drifted = checkManager(root);
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.some((e) => e.includes('dual drift'))).toBe(true);
  });

  it('checkManager fails when .grok/rules dual drifts from content (Grok load path)', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    writeManagerAdapterContent(root);
    expect(checkManager(root).ok).toBe(true);

    const dual = join(root, '.grok/rules/code-over-docs.md');
    writeFileSync(dual, `${readFileSync(dual, 'utf-8')}\n// grok dual drift\n`, 'utf-8');
    const drifted = checkManager(root);
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.some((e) => e.includes('.grok/rules/code-over-docs.md'))).toBe(true);
  });

  it('materialize preserves existing monorepo manager fields', () => {
    const root = tempProject();
    writeManager(root, {
      version: 1,
      name: 'RevealUI monorepo',
      contentRoot: 'content',
      tracker: {
        path: 'docs/TRACKER.md',
        note: 'Fleet day-to-day board lives in private .jv',
      },
      adapters: [
        { id: 'claude-code', projectTree: '.claude', rank: 'equal' },
        { id: 'cursor', projectTree: '.cursor', rank: 'equal' },
        { id: 'opencode', projectTree: '.opencode', rank: 'equal' },
        { id: 'vscode', projectTree: null, rank: 'equal' },
        { id: 'grok', projectTree: null, rank: 'equal' },
        { id: 'revealui-agent', projectTree: null, rank: 'equal' },
        { id: 'revdev', projectTree: null, rank: 'equal' },
      ],
      mcp: { configPath: 'mcp.json' },
      contentPackage: '@revealui/harnesses',
    });
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    const cfg = loadManager(root);
    expect(cfg.name).toBe('RevealUI monorepo');
    expect(cfg.tracker.note).toContain('private .jv');
  });

  it('check fails without manager and passes after materialize + content', () => {
    const root = tempProject();
    expect(checkManager(root).ok).toBe(false);
    writeManager(root);
    // Manager alone is no longer enough (GAP-421 content ADR phase 1): content
    // tree must exist. writeManager without materialize content → not ok.
    const managerOnly = checkManager(root);
    expect(managerOnly.ok).toBe(false);
    expect(managerOnly.errors.some((e) => e.includes('content'))).toBe(true);

    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    writeManagerAdapterContent(root);
    const after = checkManager(root);
    expect(after.ok).toBe(true);
  });

  it('checkManager fails when a registered RevDev consume-content stub is missing', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({ adapters: [{ id: 'codex' }, { id: 'revdev' }] }),
      adapters: ['codex'],
    });
    const checked = checkManager(root);
    expect(checked.ok).toBe(false);
    expect(checked.errors.some((w) => w.includes('revdev.md'))).toBe(true);
  });

  it('check fails when content tree is missing after manager.json exists', () => {
    const root = tempProject();
    writeManager(root);
    const result = checkManager(root);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('missing or empty') && e.includes('content'))).toBe(
      true,
    );
  });

  it('writeManager is a no-op when content is already identical', () => {
    const root = tempProject();
    writeManager(root, ManagerSchema.parse({ version: 1, name: 'same', contentRoot: 'content' }));
    const before = readFileSync(join(root, '.revealui/manager.json'), 'utf-8');
    writeManager(root, ManagerSchema.parse({ version: 1, name: 'same', contentRoot: 'content' }));
    const after = readFileSync(join(root, '.revealui/manager.json'), 'utf-8');
    expect(after).toBe(before);
  });
  it('keeps project rules canonical in the configured content root and regenerates vendor pointers', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({
      contentRoot: 'shared/policy',
      adapters: [{ id: 'claude-code', projectTree: '.claude' }],
    });
    writeManager(root, config);
    const rules = join(root, '.revealui/shared/policy/rules');
    mkdirSync(rules, { recursive: true });
    const canonical = join(rules, 'project-owned-review.md');
    const body = 'Reviewed project policy.\n';
    writeFileSync(canonical, body);
    materializeManager(root, { config, adapters: ['claude-code'] });
    writeManagerAdapterContent(root);
    const vendor = join(root, '.claude/rules/project-owned-review.md');
    expect(readFileSync(vendor, 'utf8')).toContain(
      '.revealui/shared/policy/rules/project-owned-review.md',
    );
    expect(readFileSync(vendor, 'utf8')).not.toContain(body.trim());
    const ledger = JSON.parse(readFileSync(join(root, '.claude/.revcon-manifest.json'), 'utf8'));
    expect(ledger.files['rules/project-owned-review.md'].source).toBe(
      '.revealui/shared/policy/rules/project-owned-review.md',
    );
    expect(checkManager(root).ok).toBe(true);
    writeFileSync(vendor, 'vendor policy fork');
    expect(
      checkManager(root).errors.some((error) =>
        error.includes('stale generated .claude/rules/project-owned-review.md'),
      ),
    ).toBe(true);
    expect(() => writeManagerAdapterContent(root)).toThrow('ownership conflict');
    expect(readFileSync(canonical, 'utf8')).toBe(body);
  });

  it('preserves colliding project policy across Claude, Grok and Codex with existing ownership profiles', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({ contentRoot: 'shared/policy' });
    writeManager(root, config);
    const canonical = join(root, '.revealui/shared/policy/rules/code-over-docs.md');
    const body = '# Reviewed owner policy\nKeep {{literal}} bytes';
    mkdirSync(dirname(canonical), { recursive: true });
    writeFileSync(canonical, body);
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(
      join(root, '.claude/.revcon-manifest.json'),
      JSON.stringify({
        mode: 'copy',
        editor: 'claude',
        profiles: ['preserved-owner'],
        files: {
          'rules/code-over-docs.md': {
            source: 'profiles/owner/rules/code-over-docs.md',
            sha256: '0'.repeat(64),
          },
          'agents/unrelated.md': {
            source: 'profiles/owner/agents/unrelated.md',
            sha256: 'a'.repeat(64),
          },
        },
      }),
    );
    materializeManager(root, {
      config: ManagerSchema.parse({
        ...loadManager(root),
        adapters: [
          { id: 'claude-code' },
          { id: 'cursor' },
          { id: 'opencode' },
          { id: 'grok' },
          { id: 'codex' },
          { id: 'revdev' },
        ],
      }),
    });
    writeManagerAdapterContent(root);
    expect(readFileSync(canonical, 'utf8')).toBe(body);
    expect(readFileSync(join(root, '.claude/rules/code-over-docs.md'), 'utf8')).toContain(
      '.revealui/shared/policy/rules/code-over-docs.md',
    );
    expect(readFileSync(join(root, '.grok/rules/code-over-docs.md'), 'utf8')).toBe(body);
    expect(readFileSync(join(root, '.revealui/adapters/codex.md'), 'utf8')).toContain(
      '.revealui/shared/policy/rules/code-over-docs.md',
    );
    const ledger = JSON.parse(readFileSync(join(root, '.claude/.revcon-manifest.json'), 'utf8'));
    expect(ledger.profiles).toEqual(['preserved-owner']);
    expect(ledger.files['agents/unrelated.md'].source).toBe('profiles/owner/agents/unrelated.md');
    expect(ledger.files['rules/code-over-docs.md'].source).toBe(
      '.revealui/shared/policy/rules/code-over-docs.md',
    );
    expect(checkManager(root).errors).toEqual([]);
    writeManagerAdapterContent(root);
    expect(readFileSync(canonical, 'utf8')).toBe(body);
    expect(checkManager(root).ok).toBe(true);
  });

  it('regenerates recorded package rules and preserves a subsequent canonical edit', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({
      adapters: [{ id: 'claude-code', projectTree: '.claude' }],
    });
    materializeManager(root, { config, adapters: ['claude-code'] });
    writeManagerAdapterContent(root);
    const manifest = buildManifest();
    const updated = {
      ...manifest,
      rules: manifest.rules.map((rule) =>
        rule.id === 'code-over-docs' ? { ...rule, content: 'New package definition.\n' } : rule,
      ),
    };
    writeManagerAdapterContent(root, { manifest: updated });
    const canonical = join(root, '.revealui/content/rules/code-over-docs.md');
    expect(readFileSync(canonical, 'utf8')).toBe('New package definition.\n');
    const ledger = JSON.parse(readFileSync(join(root, '.claude/.revcon-manifest.json'), 'utf8'));
    expect(ledger.files['rules/code-over-docs.md'].source).toBe(
      'harnesses:rules/code-over-docs.md',
    );
    expect(ledger.files['rules/code-over-docs.md'].sha256).toBe(
      createHash('sha256').update('New package definition.\n').digest('hex'),
    );
    const body = 'Reviewed canonical edit without a final newline';
    writeFileSync(canonical, body);
    expect(() => writeManagerAdapterContent(root, { manifest: updated })).toThrow(
      'ownership conflict',
    );
    expect(readFileSync(canonical, 'utf8')).toBe(body);
  });

  it('keeps repeated Codex-only delivery stable without creating a Claude tree', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({ adapters: [{ id: 'codex', projectTree: null }] });
    writeManager(root, config);
    const canonical = join(root, '.revealui/content/rules/git.md');
    mkdirSync(dirname(canonical), { recursive: true });
    writeFileSync(canonical, 'Reviewed project Git policy.\n');
    materializeManager(root, { config, adapters: ['codex'] });
    writeManagerAdapterContent(root);
    const pointer = readFileSync(join(root, '.revealui/adapters/codex.md'), 'utf8');
    expect(pointer).toContain('.revealui/content/rules/git.md');
    expect(checkManager(root).errors).toEqual([]);
    materializeManager(root, { adapters: ['codex'] });
    writeManagerAdapterContent(root);
    expect(readFileSync(join(root, '.revealui/adapters/codex.md'), 'utf8')).toBe(pointer);
    expect(() => readFileSync(join(root, '.claude/.revcon-manifest.json'))).toThrow();
    expect(checkManager(root).ok).toBe(true);
  });

  it('rejects malformed ownership before generating any rule or skill delivery', () => {
    const root = tempProject();
    writeManager(root);
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeManager(root, ManagerSchema.parse({ adapters: [{ id: 'claude-code' }] }));
    writeFileSync(join(root, '.claude/.revcon-manifest.json'), '{"files":false}');
    expect(() => writeManagerAdapterContent(root)).toThrow();
    expect(() => readFileSync(join(root, '.revealui/content/rules/code-over-docs.md'))).toThrow();
    expect(() => readFileSync(join(root, '.revealui/adapters/codex-files.json'))).toThrow();
  });

  it('rejects vendor-only project policies without importing them into canonical content', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({
      adapters: [{ id: 'claude-code', projectTree: '.claude' }],
    });
    materializeManager(root, { config, adapters: ['claude-code'] });
    writeManagerAdapterContent(root);
    writeFileSync(join(root, '.claude/rules/vendor-only-review.md'), 'unreviewed vendor rule');
    expect(
      checkManager(root).errors.some((error) =>
        error.includes('missing canonical .revealui/content/rules/vendor-only-review.md'),
      ),
    ).toBe(true);
    expect(() =>
      readFileSync(join(root, '.revealui/content/rules/vendor-only-review.md')),
    ).toThrow();
  });

  it('refuses a canonical project rule symlink before generating vendor adapters', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({
      adapters: [{ id: 'claude-code', projectTree: '.claude' }],
    });
    writeManager(root, config);
    const rules = join(root, '.revealui/content/rules');
    mkdirSync(rules, { recursive: true });
    const source = join(root, 'review-source.md');
    writeFileSync(source, 'fixture policy');
    symlinkSync(source, join(rules, 'project-owned-review.md'));
    expect(() => writeManagerAdapterContent(root)).toThrow();
    expect(() => readFileSync(join(root, '.claude/rules/project-owned-review.md'))).toThrow();
    expect(readFileSync(source, 'utf8')).toBe('fixture policy');
  });
});
