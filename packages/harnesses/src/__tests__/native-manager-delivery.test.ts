import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  buildManifest,
  generateContent,
  getGenerator,
  writeManagerAdapterContent,
} from '../content/index.js';
import {
  checkManager,
  loadManager,
  ManagerSchema,
  materializeManager,
  writeManager,
} from '../manager/index.js';

const roots: string[] = [];
function project() {
  const root = mkdtempSync(join(tmpdir(), 'revealui-native-manager-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('defaults to native adapters without creating vendor homes', () => {
  const root = project();
  materializeManager(root);
  writeManagerAdapterContent(root);
  expect(checkManager(root).errors).toEqual([]);
  for (const name of ['.claude', '.cursor', '.grok', '.opencode'])
    expect(existsSync(join(root, name))).toBe(false);
  expect(loadManager(root).adapters.map((adapter) => adapter.id)).toEqual([
    'revealui-agent',
    'revdev',
    'codex',
  ]);
});

it('honors persisted selections without silently enrolling adapters', () => {
  const root = project();
  const config = ManagerSchema.parse({ adapters: [{ id: 'revdev' }] });
  writeManager(root, config);
  materializeManager(root);
  writeManagerAdapterContent(root);
  expect(loadManager(root).adapters).toEqual(config.adapters);
  for (const name of ['.claude', '.cursor', '.grok', '.opencode', '.agents', 'AGENTS.md'])
    expect(existsSync(join(root, name))).toBe(false);
  expect(checkManager(root).errors).toEqual([]);
});

it('resolves required policy and agent reads through the configured native content root', () => {
  const root = project();
  materializeManager(root, {
    config: ManagerSchema.parse({ contentRoot: 'policy/shared' }),
  });
  const rule = readFileSync(join(root, '.revealui/policy/shared/rules/biome.md'), 'utf8');
  expect(rule).toContain('`.revealui/policy/shared/rules/unused-declarations.md`');
  expect(rule).not.toContain('.claude/');
  const dispatch = readFileSync(
    join(root, '.revealui/policy/shared/rules/agent-dispatch.md'),
    'utf8',
  );
  expect(dispatch).toContain('.revealui/policy/shared/agents/');
  expect(dispatch).not.toContain('.claude/');
  expect(existsSync(join(root, '.revealui/policy/shared/rules/unused-declarations.md'))).toBe(true);
  const linter = readFileSync(join(root, '.revealui/policy/shared/agents/linter.md'), 'utf8');
  expect(linter).toContain('`.revealui/policy/shared/rules/unused-declarations.md`');
  const security = readFileSync(
    join(root, '.revealui/policy/shared/agents/security-reviewer.md'),
    'utf8',
  );
  expect(security).toContain('NeonDB');
  expect(security).toContain('pgvector');
  for (const profile of [linter, security]) expect(profile).not.toContain('.claude/');
  const migration = readFileSync(
    join(root, '.revealui/policy/shared/skills/db-migrate/SKILL.md'),
    'utf8',
  );
  expect(migration).toContain('pnpm --filter @revealui/db db:migrate');
  expect(migration).toContain('Drizzle ORM with pgvector on NeonDB');
  expect(migration).not.toContain('Supabase client');
  expect(migration).not.toContain('dual-database');
  expect(existsSync(join(root, '.claude'))).toBe(false);
});

it('never reads or rewrites an unselected vendor ownership store', () => {
  const root = project();
  mkdirSync(join(root, '.claude'));
  const historical = join(root, '.claude/.revcon-manifest.json');
  writeFileSync(historical, '{historical-invalid');
  writeManager(root, ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }));
  materializeManager(root);
  writeManagerAdapterContent(root);
  expect(checkManager(root).errors).toEqual([]);
  expect(readFileSync(historical, 'utf8')).toBe('{historical-invalid');
  expect(existsSync(join(root, '.claude/rules'))).toBe(false);
});

it('uses the native generator identity and rejects the retired native alias', () => {
  const root = project();
  expect(getGenerator('claude-code')).toBeUndefined();
  expect(
    generateContent('revealui', buildManifest(), { projectRoot: root }).length,
  ).toBeGreaterThan(0);
});

it.each(['revdev', 'codex'])(
  'preserves an unowned native %s pointer before publishing any setup or content',
  (adapter) => {
    const root = project();
    mkdirSync(join(root, '.revealui/adapters'), { recursive: true });
    const path = join(root, `.revealui/adapters/${adapter}.md`);
    writeFileSync(path, 'Owner pointer sentinel');
    expect(() => materializeManager(root)).toThrow('ownership conflict');
    expect(readFileSync(path, 'utf8')).toBe('Owner pointer sentinel');
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
    expect(existsSync(join(root, '.revealui/content'))).toBe(false);
    expect(existsSync(join(root, '.revealui/adapters/codex-files.json'))).toBe(false);
  },
);

it('preflights a content collision before creating setup pointers', () => {
  const root = project();
  mkdirSync(join(root, '.revealui/content/skills/preflight'), { recursive: true });
  const path = join(root, '.revealui/content/skills/preflight/SKILL.md');
  writeFileSync(path, 'Owner skill sentinel');
  expect(() => materializeManager(root)).toThrow('ownership conflict');
  expect(readFileSync(path, 'utf8')).toBe('Owner skill sentinel');
  expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
  expect(existsSync(join(root, '.revealui/adapters/revdev.md'))).toBe(false);
});

it('reports modified owned setup and preserves requested config on preflight failure', () => {
  const root = project();
  materializeManager(root);
  const path = join(root, '.revealui/adapters/revdev.md');
  writeFileSync(path, 'Owner change');
  const configPath = join(root, '.revealui/manager.json');
  const before = readFileSync(configPath, 'utf8');
  const config = loadManager(root);
  expect(
    checkManager(root).errors.some((error) => error.includes('modified, or unowned setup')),
  ).toBe(true);
  expect(() =>
    materializeManager(root, { config: { ...config, name: 'Requested new name' } }),
  ).toThrow('ownership conflict');
  expect(readFileSync(configPath, 'utf8')).toBe(before);
  expect(readFileSync(path, 'utf8')).toBe('Owner change');
});

it.each(['missing-owner', 'forged-source', 'forged-hash', 'modified-file', 'missing-file'])(
  'requires original generated-output ownership and content: %s',
  (change) => {
    const root = project();
    materializeManager(root, { config: ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }) });
    const relative = '.revealui/content/agents/builder.md';
    const file = join(root, relative);
    const config = loadManager(root);
    const owner = config.generatedFiles[relative];
    expect(owner).toBeDefined();
    if (!owner) throw new Error('Expected generated fixture owner');
    if (change === 'missing-owner') delete config.generatedFiles[relative];
    if (change === 'forged-source') owner.source = 'harnesses:agents/foreign.md';
    if (change === 'forged-hash') owner.sha256 = '0'.repeat(64);
    if (change === 'modified-file') writeFileSync(file, 'Owner change');
    if (change === 'missing-file') rmSync(file);
    writeManager(root, config);
    const before = readFileSync(join(root, '.revealui/manager.json'), 'utf8');
    expect(checkManager(root).ok).toBe(false);
    expect(readFileSync(join(root, '.revealui/manager.json'), 'utf8')).toBe(before);
    if (change === 'modified-file') expect(readFileSync(file, 'utf8')).toBe('Owner change');
    if (change === 'missing-file') expect(existsSync(file)).toBe(false);
  },
);

it('preserves project canonical inputs and retired unselected ownership without adopting either', () => {
  const root = project();
  const relative = '.revealui/content/rules/project-custom.md';
  mkdirSync(join(root, '.revealui/content/rules'), { recursive: true });
  writeFileSync(join(root, relative), '# Project source\n\nOwned by this project.\n');
  const config = ManagerSchema.parse({ adapters: [{ id: 'revdev' }] });
  config.generatedFiles['.claude/retired.md'] = {
    source: 'adapter:.claude/retired.md',
    sha256: '0'.repeat(64),
  };
  writeManager(root, config);
  materializeManager(root, { config });
  const before = readFileSync(join(root, '.revealui/manager.json'), 'utf8');
  expect(checkManager(root).errors).toEqual([]);
  expect(loadManager(root).generatedFiles[relative]).toBeUndefined();
  expect(loadManager(root).generatedFiles['.claude/retired.md']).toEqual(
    config.generatedFiles['.claude/retired.md'],
  );
  expect(readFileSync(join(root, relative), 'utf8')).toBe(
    '# Project source\n\nOwned by this project.\n',
  );
  expect(readFileSync(join(root, '.revealui/manager.json'), 'utf8')).toBe(before);
  expect(existsSync(join(root, '.claude'))).toBe(false);
});

it('keeps controlled AGENTS and MCP merges compatible with owner additions', () => {
  const root = project();
  materializeManager(root, {
    config: ManagerSchema.parse({
      adapters: [
        { id: 'revealui-agent' },
        { id: 'codex' },
        { id: 'claude-code' },
        { id: 'revdev' },
      ],
    }),
  });
  const agents = join(root, 'AGENTS.md');
  const settingsPath = join(root, '.claude/settings.json');
  const ownerAgents = `${readFileSync(agents, 'utf8')}\nOwner guidance outside the managed section.\n`;
  writeFileSync(agents, ownerAgents);
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  settings.ownerSetting = { preserved: true };
  writeFileSync(settingsPath, JSON.stringify(settings));
  expect(checkManager(root).errors).toEqual([]);
  const changedAgents = ownerAgents.replace('.revealui/adapters/codex.md', '.revealui/broken.md');
  expect(changedAgents).not.toBe(ownerAgents);
  writeFileSync(agents, changedAgents);
  expect(checkManager(root).ok).toBe(false);
  writeFileSync(agents, ownerAgents);
  settings.mcpServers['knowledge-graph'].command = 'changed-command';
  writeFileSync(settingsPath, JSON.stringify(settings));
  expect(checkManager(root).ok).toBe(false);
  expect(readFileSync(agents, 'utf8')).toBe(ownerAgents);
});
