import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MANAGER_MATERIALIZE_GENERATORS, writeManagerAdapterContent } from '../content/index.js';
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
    expect(cfg.adapters.some((a) => a.id === 'claude-code' && a.rank === 'third-party')).toBe(true);
    expect(cfg.adapters.some((a) => a.id === 'revdev' && a.projectTree === null)).toBe(true);
    expect(cfg.adapters.some((a) => a.id === 'grok' && a.projectTree === '.grok')).toBe(true);
    expect(
      cfg.adapters
        .filter((a) => ['revealui-agent', 'revdev'].includes(a.id))
        .every((a) => a.rank === 'first-party'),
    ).toBe(true);
  });

  it('normalizes legacy equal ranks durably without changing project fields', () => {
    const root = tempProject();
    const config = ManagerSchema.parse({
      name: 'Legacy project',
      adapters: [
        { id: 'claude-code', projectTree: '.claude', rank: 'equal' },
        { id: 'revealui-agent', rank: 'equal' },
        { id: 'revdev', rank: 'equal' },
      ],
    });
    materializeManager(root, { config });
    const persisted = loadManager(root);
    expect(persisted.name).toBe('Legacy project');
    expect(persisted.adapters.map((adapter) => adapter.rank)).toEqual([
      'third-party',
      'first-party',
      'first-party',
    ]);
    expect(readFileSync(join(root, '.revealui/manager.json'), 'utf-8')).not.toContain('"equal"');
  });

  it('materializes and checks a native-only manager without vendor dependencies', () => {
    const root = tempProject();
    materializeManager(root, { config: ManagerSchema.parse({ adapters: [] }) });
    const written = writeManagerAdapterContent(root);
    expect(Object.keys(written.byGenerator)).toEqual(['revealui']);
    expect(written.paths.every((path) => path.startsWith('.revealui/'))).toBe(true);
    expect(written.claudeContentMirrors).toEqual([]);
    for (const vendor of ['.claude', '.cursor', '.opencode', '.grok']) {
      expect(existsSync(join(root, vendor))).toBe(false);
    }
    expect(checkManager(root).ok).toBe(true);
    expect(
      checkManager(root).warnings.some((warning) =>
        ['claude', 'cursor', 'opencode', 'grok', 'revdev'].some((vendor) =>
          warning.includes(vendor),
        ),
      ),
    ).toBe(false);
    writeFileSync(join(root, '.revealui/content/agents/docs-sync.md'), 'Stale native policy.');
    expect(checkManager(root).errors.some((error) => error.includes('definition drift'))).toBe(
      true,
    );
  });

  it('propagates only configured third-party adapters after native content', () => {
    const root = tempProject();
    materializeManager(root, {
      config: ManagerSchema.parse({
        adapters: [{ id: 'grok', projectTree: '.grok' }],
      }),
    });
    const written = writeManagerAdapterContent(root);
    expect(Object.keys(written.byGenerator)).toEqual(['revealui', 'grok']);
    expect(written.paths[0]).toContain('.revealui/content/');
    expect(existsSync(join(root, '.grok'))).toBe(true);
    expect(existsSync(join(root, '.claude'))).toBe(false);
    expect(existsSync(join(root, '.cursor'))).toBe(false);
    expect(existsSync(join(root, '.opencode'))).toBe(false);
    expect(checkManager(root).ok).toBe(true);
    rmSync(join(root, '.grok/rules/code-over-docs.md'));
    expect(checkManager(root).errors.some((error) => error.includes('.grok/'))).toBe(true);
  });

  it('materialize writes manager.json and configured adapter stubs', () => {
    const root = tempProject();
    const result = materializeManager(root);
    expect(result.managerPath).toContain('.revealui/manager.json');
    const cfg = loadManager(root);
    expect(cfg.version).toBe(1);
    const stub = readFileSync(join(root, '.claude/rules/00-revealui-manager.md'), 'utf-8');
    expect(stub).toContain('.revealui/manager.json');
    expect(stub).toContain('first-party');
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
    expect(cursorStub).toContain('third-party');
    const opencodeStub = readFileSync(join(root, '.opencode/revealui-manager.md'), 'utf-8');
    expect(opencodeStub).toContain('.revealui/manager.json');
    expect(opencodeStub).toContain('third-party');
    const revdevStub = readFileSync(join(root, '.revealui/adapters/revdev.md'), 'utf-8');
    expect(revdevStub).toContain('.revealui/content/');
    expect(revdevStub).toContain('Do not create');
    expect(revdevStub).toContain('first-party consumers');
  });

  it('materialize emits Grok peer SessionStart/SessionEnd control-layer hooks', () => {
    const root = tempProject();
    materializeManager(root);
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

  it('writeManagerAdapterContent emits manager content + cursor hooks + opencode surfaces', () => {
    const root = tempProject();
    materializeManager(root);
    const written = writeManagerAdapterContent(root);
    expect(MANAGER_MATERIALIZE_GENERATORS).toEqual([
      'revealui',
      'claude-code',
      'cursor',
      'opencode',
      'grok',
    ]);
    expect(written.byGenerator.revealui).toBeGreaterThan(0);
    expect(written.byGenerator['claude-code']).toBeGreaterThan(0);
    expect(written.byGenerator.cursor).toBe(1);
    expect(written.byGenerator.opencode).toBeGreaterThan(0);
    expect(written.byGenerator.grok).toBeGreaterThan(0);
    const generatorTotal =
      written.byGenerator.revealui +
      written.byGenerator['claude-code'] +
      written.byGenerator.cursor +
      written.byGenerator.opencode +
      written.byGenerator.grok;
    // GAP-421 phase 2: definition rules also mirrored under .claude/rules/
    expect(written.claudeRuleMirrors.length).toBeGreaterThan(0);
    expect(written.total).toBe(generatorTotal);
    for (const relativePath of written.claudeContentMirrors) {
      const managerPath = join(
        '.revealui/content',
        relative(join(root, '.claude'), join(root, relativePath)),
      );
      expect(readFileSync(join(root, relativePath), 'utf-8')).toBe(
        readFileSync(join(root, managerPath), 'utf-8'),
      );
    }

    const hooks = JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf-8')) as {
      version: number;
      hooks: Record<string, Array<{ command: string; type: string }>>;
    };
    expect(hooks.version).toBe(1);
    expect(hooks.hooks.sessionStart?.[0]?.command).toContain('session adapter cursor');
    expect(hooks.hooks.sessionStart?.[1]?.command).toContain('revealui-harnesses hook cursor');

    // Manager content (revealui generator) still lands under .revealui/content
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
    materializeManager(root);
    writeManagerAdapterContent(root);
    expect(checkManager(root).ok).toBe(true);

    const dual = join(root, '.claude/rules/code-over-docs.md');
    writeFileSync(dual, `${readFileSync(dual, 'utf-8')}\n// dual drift\n`, 'utf-8');
    const drifted = checkManager(root);
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.some((e) => e.includes('dual drift'))).toBe(true);
  });

  it.each(['agents/docs-sync.md', 'skills/revealui-testing/SKILL.md', 'commands/gate.md'])(
    'materialize repairs stale %s policy without altering custom vendor files',
    (relativePath) => {
      const root = tempProject();
      materializeManager(root);
      writeManagerAdapterContent(root);
      const dual = join(root, '.claude', relativePath);
      const custom = join(root, '.claude/rules/custom-project-rule.md');
      writeFileSync(custom, 'Project-specific rule.');
      writeFileSync(dual, 'Stale policy.');
      expect(checkManager(root).errors.some((error) => error.includes(relativePath))).toBe(true);
      writeManagerAdapterContent(root);
      expect(checkManager(root).ok).toBe(true);
      expect(readFileSync(dual, 'utf-8')).toBe(
        readFileSync(join(root, '.revealui/content', relativePath), 'utf-8'),
      );
      expect(readFileSync(custom, 'utf-8')).toBe('Project-specific rule.');
    },
  );

  it('materializes and validates a configured content root', () => {
    const root = tempProject();
    materializeManager(root, { config: ManagerSchema.parse({ contentRoot: 'policy' }) });
    const written = writeManagerAdapterContent(root);
    expect(written.paths).toContain(join('.revealui/policy/agents/docs-sync.md'));
    expect(readFileSync(join(root, '.claude/agents/docs-sync.md'), 'utf-8')).toBe(
      readFileSync(join(root, '.revealui/policy/agents/docs-sync.md'), 'utf-8'),
    );
    expect(checkManager(root).ok).toBe(true);
  });

  it('detects equally stale manager and vendor copies', () => {
    const root = tempProject();
    materializeManager(root);
    writeManagerAdapterContent(root);
    writeFileSync(join(root, '.revealui/content/agents/docs-sync.md'), 'Same stale policy.');
    writeFileSync(join(root, '.claude/agents/docs-sync.md'), 'Same stale policy.');
    expect(checkManager(root).errors.some((error) => error.includes('definition drift'))).toBe(
      true,
    );
  });

  it('rejects malformed manager configuration before writing content', () => {
    const root = tempProject();
    materializeManager(root);
    writeFileSync(join(root, '.revealui/manager.json'), '{');
    expect(() => writeManagerAdapterContent(root)).toThrow();
  });

  it('mirrors discoverable skill frontmatter and configured agent isolation', () => {
    const root = tempProject();
    materializeManager(root);
    const written = writeManagerAdapterContent(root);
    for (const relativePath of written.claudeContentMirrors.filter(
      (path) => basename(path) === 'SKILL.md',
    )) {
      const content = readFileSync(join(root, relativePath), 'utf-8');
      expect(content.startsWith('---\nname: ')).toBe(true);
      expect(content).toContain('\ndescription: ');
    }
    const builder = readFileSync(join(root, '.claude/agents/builder.md'), 'utf-8');
    expect(builder).toContain('\nname: builder\n');
    expect(builder).toContain('\nisolation: worktree\n');
  });

  it('checkManager fails when .grok/rules dual drifts from content (Grok load path)', () => {
    const root = tempProject();
    materializeManager(root);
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
    materializeManager(root);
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

    materializeManager(root);
    writeManagerAdapterContent(root);
    const after = checkManager(root);
    expect(after.ok).toBe(true);
  });

  it('checkManager warns when the RevDev consume-content stub is missing', () => {
    const root = tempProject();
    materializeManager(root, {
      adapters: ['claude-code', 'cursor', 'opencode', 'grok'],
    });
    writeManagerAdapterContent(root);
    const checked = checkManager(root);
    expect(checked.ok).toBe(true);
    expect(checked.warnings.some((w) => w.includes('revdev.md'))).toBe(true);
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
    writeManager(root, { version: 1, name: 'same', contentRoot: 'content' });
    const before = readFileSync(join(root, '.revealui/manager.json'), 'utf-8');
    writeManager(root, { version: 1, name: 'same', contentRoot: 'content' });
    const after = readFileSync(join(root, '.revealui/manager.json'), 'utf-8');
    expect(after).toBe(before);
  });
});
