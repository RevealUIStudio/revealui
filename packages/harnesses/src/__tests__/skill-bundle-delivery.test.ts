import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { listSkillCatalog, writeManagerAdapterContent } from '../content/index.js';
import { skillFileHash } from '../content/skill-bundles.js';
import {
  applyManagerTransition,
  checkManager,
  loadManager,
  ManagerSchema,
  managerTransitionSha256,
  planManagerTransition,
  writeManager,
} from '../manager/index.js';

const roots: string[] = [];
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'revealui-skill-bundle-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const source = temporary();
  const project = temporary();
  const files = {
    'SKILL.md':
      '---\nname: revealui-recover\ndescription: Native recovery metadata\nallowed-tools: Read, Grep, Glob\n---\nRead scripts/inventory.js as the canonical observation contract.\n',
    'scripts/inventory.js': '// portable resource\n',
    'agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
  };
  for (const [path, content] of Object.entries(files)) {
    const destination = join(source, 'skills/revealui-recover', path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
  const git = (args: string[]) =>
    execFileSync('git', ['-C', source, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(['init']);
  git(['add', '.']);
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'Synthetic source',
  ]);
  const config = ManagerSchema.parse({
    contentRoot: 'policy/generated',
    skillBundles: [
      {
        id: 'revealui-recover',
        repository: 'revskills',
        revision: git(['rev-parse', 'HEAD']),
        files: Object.fromEntries(
          Object.entries(files).map(([path, content]) => [path, skillFileHash(content)]),
        ),
      },
    ],
  });
  writeManager(project, config);
  return { source, project, config, files };
}

it('delivers canonical bytes and resources; catalog/check/rematerialize survive source removal and relocation', () => {
  const { source, project, files } = fixture();
  writeManagerAdapterContent(project, { revskillsRoot: source });
  const relocated = temporary();
  cpSync(project, relocated, { recursive: true });
  rmSync(source, { recursive: true });
  rmSync(project, { recursive: true });
  expect(checkManager(relocated).errors).toEqual([]);
  writeManagerAdapterContent(relocated);
  const skill = listSkillCatalog({ projectRoot: relocated }).find(
    (entry) => entry.id === 'revealui-recover',
  );
  expect(skill?.source).toBe('content');
  expect(skill?.path).toBe(
    join(relocated, '.revealui/policy/generated/skills/revealui-recover/SKILL.md'),
  );
  for (const [path, content] of Object.entries(files)) {
    expect(readFileSync(join(relocated, '.agents/skills/revealui-recover', path), 'utf8')).toBe(
      content,
    );
  }
  expect(JSON.stringify(loadManager(relocated))).not.toContain(source);
});

it('transitions native selections with preserved bundle pins and retired adapter files after source removal', () => {
  const { source, project, config, files } = fixture();
  writeManagerAdapterContent(project, { revskillsRoot: source });
  rmSync(source, { recursive: true });
  const retiredPath = '.revealui/adapters/codex.md';
  const retired = readFileSync(join(project, retiredPath), 'utf8');
  const plan = planManagerTransition(project, {
    adapters: ['revealui-agent', 'revdev'],
    claimPaths: [],
  });
  expect(plan.retainedOwnedPaths).toContain(retiredPath);
  const resource = join(
    project,
    '.revealui/policy/generated/skills/revealui-recover/scripts/inventory.js',
  );
  const before = readFileSync(join(project, '.revealui/manager.json'), 'utf8');
  writeFileSync(resource, 'Changed pinned resource');
  expect(() => applyManagerTransition(project, plan, managerTransitionSha256(plan))).toThrow();
  expect(readFileSync(join(project, '.revealui/manager.json'), 'utf8')).toBe(before);
  writeFileSync(resource, files['scripts/inventory.js']);
  applyManagerTransition(project, plan, managerTransitionSha256(plan));
  expect(loadManager(project).skillBundles).toEqual(config.skillBundles);
  expect(loadManager(project).contentRoot).toBe(config.contentRoot);
  expect(readFileSync(join(project, retiredPath), 'utf8')).toBe(retired);
  writeManagerAdapterContent(project);
  expect(checkManager(project).errors).toEqual([]);
  expect(
    listSkillCatalog({ projectRoot: project }).find((skill) => skill.id === 'revealui-recover')
      ?.source,
  ).toBe('content');
});

it.each(['revision', 'hash', 'extra', 'link', 'missing'])(
  'rejects an unverified source closure before writing canonical or native skills: %s',
  (kind) => {
    const { source, project, config } = fixture();
    const path = join(source, 'skills/revealui-recover/scripts/inventory.js');
    if (kind === 'revision') {
      config.skillBundles[0]!.revision = '0'.repeat(40);
      writeManager(project, config);
    }
    if (kind === 'hash') writeFileSync(path, '// changed');
    if (kind === 'extra')
      writeFileSync(join(source, 'skills/revealui-recover/unpinned.txt'), 'extra');
    if (kind === 'link') {
      rmSync(path);
      symlinkSync('/etc/passwd', path);
    }
    if (kind === 'missing') rmSync(path);
    expect(() => writeManagerAdapterContent(project, { revskillsRoot: source })).toThrow();
    expect(existsSync(join(project, '.agents/skills'))).toBe(false);
    expect(existsSync(join(project, '.revealui/policy/generated'))).toBe(false);
  },
);

it('fails local readiness and catalog for missing or modified required resources', () => {
  const { source, project } = fixture();
  writeManagerAdapterContent(project, { revskillsRoot: source });
  const resource = join(
    project,
    '.revealui/policy/generated/skills/revealui-recover/scripts/inventory.js',
  );
  writeFileSync(resource, 'modified');
  expect(checkManager(project).ok).toBe(false);
  expect(() => listSkillCatalog({ projectRoot: project })).toThrow('mismatch');
  rmSync(resource);
  expect(checkManager(project).ok).toBe(false);
  expect(() => listSkillCatalog({ projectRoot: project })).toThrow('Missing pinned');
});

it('preserves preexisting matching but unowned native resources', () => {
  const { source, project, files } = fixture();
  const path = join(project, '.revealui/policy/generated/skills/revealui-recover/SKILL.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, files['SKILL.md']);
  expect(() => writeManagerAdapterContent(project, { revskillsRoot: source })).toThrow(
    'ownership conflict',
  );
  expect(readFileSync(path, 'utf8')).toBe(files['SKILL.md']);
});

it('binds provenance to raw committed bytes even when Git replace refs exist', () => {
  const { source, project, config, files } = fixture();
  const git = (args: string[]) =>
    execFileSync('git', ['-C', source, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const original = config.skillBundles[0]!.revision;
  const changed = `${files['SKILL.md']}Replacement body\n`;
  writeFileSync(join(source, 'skills/revealui-recover/SKILL.md'), changed);
  git(['add', '.']);
  git([
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'Synthetic replacement',
  ]);
  const replacement = git(['rev-parse', 'HEAD']);
  git(['update-ref', 'HEAD', original]);
  git(['replace', original, replacement]);
  config.skillBundles[0]!.files['SKILL.md'] = skillFileHash(changed);
  writeManager(project, config);
  expect(() => writeManagerAdapterContent(project, { revskillsRoot: source })).toThrow(
    'committed source mismatch',
  );
  expect(existsSync(join(project, '.agents/skills'))).toBe(false);
});

it('refuses promisor Git source before reading objects', () => {
  const { source, project } = fixture();
  execFileSync('git', ['-C', source, 'config', 'remote.fixture.promisor', 'true']);
  expect(() => writeManagerAdapterContent(project, { revskillsRoot: source })).toThrow(
    'complete local Git objects',
  );
  expect(existsSync(join(project, '.agents/skills'))).toBe(false);
});
