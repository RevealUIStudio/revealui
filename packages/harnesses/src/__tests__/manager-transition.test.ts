import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildManifest, writeManagerAdapterContent } from '../content/index.js';
import {
  applyManagerTransition,
  checkManager,
  loadManager,
  loadManagerTransitionPlan,
  ManagerSchema,
  managerTransitionSha256,
  materializeManager,
  planManagerTransition,
  writeManager,
} from '../manager/index.js';
import {
  MANAGER_MAX_ENTRIES,
  MANAGER_MAX_FILE_BYTES,
  MANAGER_MAX_PLAN_BYTES,
  type ManagerTransitionPlan,
} from '../manager/schema.js';

vi.mock('node:fs', async (original) => {
  const module = await original<typeof import('node:fs')>();
  return { ...module, renameSync: vi.fn(module.renameSync) };
});
const mutation = vi.hoisted(() => ({ beforePublish: undefined as (() => void) | undefined }));
vi.mock('../manager/publication.js', async (original) => {
  const module = await original<typeof import('../manager/publication.js')>();
  return {
    ...module,
    prepareManagedPublication: (...args: Parameters<typeof module.prepareManagedPublication>) => {
      const publish = module.prepareManagedPublication(...args);
      return (...publishArgs: Parameters<typeof publish>) => {
        mutation.beforePublish?.();
        return publish(...publishArgs);
      };
    },
  };
});
const roots: string[] = [];
const pointer = '.revealui/adapters/revdev.md';
const rule = '.revealui/content/rules/agent-dispatch.md';
const custom = '.revealui/content/rules/project-custom.md';
const request = { adapters: ['revealui-agent', 'revdev'] as const, claimPaths: [pointer, rule] };
function put(root: string, path: string, text: string) {
  fs.mkdirSync(dirname(join(root, path)), { recursive: true });
  fs.writeFileSync(join(root, path), text);
}
function project() {
  const root = fs.mkdtempSync(join(tmpdir(), 'revealui-manager-transition-'));
  roots.push(root);
  writeManager(
    root,
    ManagerSchema.parse({
      name: 'Owner project',
      tracker: { path: 'docs/BOARD.md', note: 'Owner note' },
      adapters: [{ id: 'grok' }, { id: 'revdev' }],
    }),
  );
  put(root, pointer, 'Historical native pointer\n');
  put(root, rule, 'Historical policy\n');
  put(root, custom, 'Owner policy with literal {{TOKEN}}\n');
  return root;
}
function preview(root: string, claims = [...request.claimPaths]) {
  return planManagerTransition(root, { adapters: [...request.adapters], claimPaths: claims });
}
function apply(root: string, plan: ManagerTransitionPlan) {
  return applyManagerTransition(root, plan, managerTransitionSha256(plan));
}
function tree(root: string) {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== 'materialize.lock')
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path.slice(root.length + 1), fs.readFileSync(path).toString('hex')];
      })
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}
afterEach(() => {
  mutation.beforePublish = undefined;
  vi.mocked(fs.renameSync).mockRestore();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('rejects manager edits at the actual intent boundary without replacing the owner edit', () => {
  const root = project();
  const plan = preview(root);
  let before: ReturnType<typeof tree> | undefined;
  mutation.beforePublish = () => {
    writeManager(root, { ...loadManager(root), name: 'Owner edit during preflight' });
    before = tree(root);
  };
  expect(() => apply(root, plan)).toThrow('configuration changed before publication');
  expect(tree(root)).toEqual(before);
  expect(loadManager(root).publication).toBeUndefined();
});

it('rejects an identical project replacement at the same path', () => {
  const root = project();
  const plan = preview(root);
  const previous = `${root}-previous`;
  fs.renameSync(root, previous);
  roots.push(previous);
  fs.cpSync(previous, root, { recursive: true });
  const before = tree(root);
  expect(() => apply(root, plan)).toThrow('changed since review');
  expect(tree(root)).toEqual(before);
});

it('previews exact changes without publishing and preserves custom policy and project metadata', () => {
  const root = project();
  for (const vendor of ['.claude', '.grok', '.agents'])
    put(root, `${vendor}/.revcon-manifest.json`, '{invalid');
  const before = tree(root);
  const plan = preview(root);
  expect(tree(root)).toEqual(before);
  expect(plan.unclaimedPaths).toEqual([]);
  expect(plan.inputs.find((input) => input.relativePath === custom)?.text).toContain('{{TOKEN}}');
  expect(plan.files.find((file) => file.relativePath === rule)?.before?.text).toBe(
    'Historical policy\n',
  );
  expect(plan.files.find((file) => file.relativePath === rule)?.after.text).toContain(
    '.revealui/content/agents/',
  );
  expect(plan.files.every((file) => file.relativePath.startsWith('.revealui/'))).toBe(true);
  apply(root, plan);
  expect(fs.readFileSync(join(root, '.revealui/manager.json'), 'utf8')).toBe(
    plan.managerAfter.text,
  );
  const config = loadManager(root);
  expect(config.name).toBe('Owner project');
  expect(config.tracker).toEqual({ path: 'docs/BOARD.md', note: 'Owner note' });
  expect(config.adapters.map((adapter) => adapter.id)).toEqual(request.adapters);
  expect(config.generatedFiles[custom]).toBeUndefined();
  expect(fs.readFileSync(join(root, custom), 'utf8')).toBe('Owner policy with literal {{TOKEN}}\n');
  materializeManager(root);
  expect(checkManager(root).errors).toEqual([]);
  for (const vendor of ['.claude', '.grok', '.agents'])
    expect(fs.readFileSync(join(root, vendor, '.revcon-manifest.json'), 'utf8')).toBe('{invalid');
  const relocated = fs.mkdtempSync(join(tmpdir(), 'revealui-manager-relocated-'));
  roots.push(relocated);
  fs.cpSync(join(root, '.revealui'), join(relocated, '.revealui'), { recursive: true });
  materializeManager(relocated);
  expect(checkManager(relocated).errors).toEqual([]);
});

it('never infers a claim from matching bytes or an omitted canonical source', () => {
  const root = project();
  const proposed = preview(root);
  const output = proposed.files.find((file) => file.relativePath === pointer);
  if (!output) throw new Error('Missing fixture pointer');
  put(root, pointer, output.after.text);
  const unclaimed = preview(root, []);
  expect(unclaimed.unclaimedPaths).toContain(pointer);
  expect(unclaimed.files.some((file) => file.relativePath === rule)).toBe(false);
  const before = tree(root);
  expect(() => apply(root, unclaimed)).toThrow('unclaimed destinations');
  expect(() =>
    writeManagerAdapterContent(root, {
      config: ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }),
    }),
  ).toThrow('ownership conflict');
  expect(tree(root)).toEqual(before);
});

it.each([
  'digest',
  'wrong-root',
  'tampered',
  'partial',
  'stale-output',
  'stale-manager',
  'stale-canonical',
  'new-canonical',
])('rejects %s before writing any content or configuration', (caseName) => {
  const root = project();
  const plan = preview(root);
  let target = root;
  let digest = managerTransitionSha256(plan);
  if (caseName === 'digest') digest = '0'.repeat(64);
  if (caseName === 'wrong-root') target = project();
  if (caseName === 'tampered') {
    plan.managerAfter.text = '{}';
    digest = managerTransitionSha256(plan);
  }
  if (caseName === 'partial') {
    plan.files.pop();
    digest = managerTransitionSha256(plan);
  }
  if (caseName === 'stale-output') put(root, pointer, 'Owner edit');
  if (caseName === 'stale-manager')
    writeManager(root, { ...loadManager(root), name: 'Owner renamed' });
  if (caseName === 'stale-canonical') put(root, custom, 'Owner new policy');
  if (caseName === 'new-canonical')
    put(root, '.revealui/content/rules/new-policy.md', 'New policy');
  const before = tree(target);
  expect(() => applyManagerTransition(target, plan, digest)).toThrow(/review|changed/);
  expect(tree(target)).toEqual(before);
});

it('binds source definitions but not a manifest inspection timestamp', () => {
  const root = project();
  const manifest = buildManifest();
  const plan = planManagerTransition(
    root,
    { adapters: [...request.adapters], claimPaths: request.claimPaths },
    { manifest },
  );
  const changed = structuredClone(manifest);
  const first = changed.rules[0];
  if (!first) throw new Error('Missing fixture rule');
  first.content += '\nChanged source';
  const before = tree(root);
  expect(() =>
    applyManagerTransition(root, plan, managerTransitionSha256(plan), { manifest: changed }),
  ).toThrow('changed since review');
  expect(tree(root)).toEqual(before);
  applyManagerTransition(root, plan, managerTransitionSha256(plan), {
    manifest: { ...manifest, generatedAt: '2000-01-01T00:00:00.000Z' },
  });
  expect(checkManager(root).errors).toEqual([]);
});

it.each(['unknown-claim', 'unknown-config', 'foreign-ledger', 'symlink', 'owned-edit'])(
  'refuses %s without adopting or suppressing owner state',
  (caseName) => {
    const root = project();
    let claims = [...request.claimPaths];
    if (caseName === 'unknown-claim') claims = ['.revealui/unknown.md'];
    if (caseName === 'unknown-config') {
      const config = { ...loadManager(root), ownerMetadata: 'Do not discard' };
      put(root, '.revealui/manager.json', JSON.stringify(config));
    }
    if (caseName === 'foreign-ledger') put(root, '.revealui/.revcon-manifest.json', '{invalid');
    if (caseName === 'symlink') {
      fs.unlinkSync(join(root, pointer));
      fs.symlinkSync(join(root, custom), join(root, pointer));
    }
    if (caseName === 'owned-edit') {
      apply(root, preview(root));
      put(root, pointer, 'Owner edit');
      claims = [];
    }
    const before = tree(root);
    expect(() => preview(root, claims)).toThrow();
    expect(tree(root)).toEqual(before);
  },
);

function interrupted(root: string, point: 'first' | 'middle' | 'finalize') {
  const plan = preview(root);
  const original = vi.mocked(fs.renameSync).getMockImplementation();
  if (!original) throw new Error('Missing filesystem implementation');
  let files = 0;
  let managers = 0;
  vi.mocked(fs.renameSync).mockImplementation((from, to) => {
    const path = String(to);
    if (path.startsWith(join(root, '.revealui/content/'))) files++;
    if (path === join(root, '.revealui/manager.json')) managers++;
    if (
      (point === 'first' && files === 1) ||
      (point === 'middle' && files === 4) ||
      (point === 'finalize' && managers === 2)
    )
      throw new Error('Injected transition interruption');
    return original(from, to);
  });
  expect(() => apply(root, plan)).toThrow('Injected transition interruption');
  vi.mocked(fs.renameSync).mockImplementation(original);
  return plan;
}

it.each(['first', 'middle', 'finalize'] as const)(
  'resumes %s interruption through ordinary materialization',
  (point) => {
    const root = project();
    const plan = interrupted(root, point);
    expect(loadManager(root).publication?.transition).toEqual({
      projectRoot: root,
      rootIdentity: plan.rootIdentity,
      managerBeforeSha256: plan.managerBefore.sha256,
      reviewedSha256: managerTransitionSha256(plan),
      sourceSha256: plan.sourceSha256,
    });
    expect(checkManager(root).ok).toBe(false);
    expect(() => preview(root, [])).toThrow('pending manager publication');
    materializeManager(root);
    expect(loadManager(root).publication).toBeUndefined();
    expect(fs.readFileSync(join(root, '.revealui/manager.json'), 'utf8')).toBe(
      plan.managerAfter.text,
    );
    expect(checkManager(root).errors).toEqual([]);
  },
);

it.each([
  'canonical',
  'new-canonical',
  'removed-canonical',
  'package',
  'modified-output',
  'huge-output',
  'relocated',
  'replaced',
  'foreign-ledger',
])('preserves pending ownership when %s changes before retry', (caseName) => {
  const root = project();
  interrupted(root, 'middle');
  const manifest = buildManifest();
  if (caseName === 'canonical') put(root, custom, 'Changed policy');
  if (caseName === 'removed-canonical') fs.unlinkSync(join(root, custom));
  if (caseName === 'foreign-ledger') put(root, '.revealui/.revcon-manifest.json', '{invalid');
  if (caseName === 'new-canonical')
    put(root, '.revealui/content/rules/new-policy.md', 'New policy');
  if (caseName === 'package') manifest.generatedAt = '2000-01-01T00:00:00.000Z';
  if (caseName === 'package') manifest.agents = [];
  if (caseName === 'modified-output') put(root, pointer, 'Owner modified pointer');
  if (caseName === 'huge-output') put(root, pointer, 'x'.repeat(MANAGER_MAX_FILE_BYTES + 1));
  let target = root;
  if (caseName === 'replaced') {
    const previous = `${root}-previous`;
    fs.renameSync(root, previous);
    roots.push(previous);
    fs.cpSync(previous, root, { recursive: true });
  }
  if (caseName === 'relocated') {
    target = fs.mkdtempSync(join(tmpdir(), 'revealui-transition-pending-relocated-'));
    roots.push(target);
    fs.cpSync(join(root, '.revealui'), join(target, '.revealui'), { recursive: true });
  }
  const before = tree(target);
  if (caseName === 'huge-output')
    expect(() => writeManagerAdapterContent(target, { manifest })).toThrow('file byte limit');
  else expect(() => writeManagerAdapterContent(target, { manifest })).toThrow();
  expect(tree(target)).toEqual(before);
});

it('bounds review-file bytes before JSON parsing', () => {
  const root = project();
  const path = join(root, 'oversize-review.json');
  const fd = fs.openSync(path, 'w');
  try {
    fs.ftruncateSync(fd, MANAGER_MAX_PLAN_BYTES + 1);
  } finally {
    fs.closeSync(fd);
  }
  expect(() => loadManagerTransitionPlan(path)).toThrow('file byte limit');
});

it.each(['root', 'tracker', 'adapter', 'mcp', 'owner', 'intent'])(
  'preserves unsupported %s metadata on an interrupted retry',
  (location) => {
    const root = project();
    interrupted(root, 'middle');
    const path = join(root, '.revealui/manager.json');
    const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
    const target =
      location === 'tracker'
        ? raw.tracker
        : location === 'adapter'
          ? raw.adapters[0]
          : location === 'mcp'
            ? raw.mcp
            : location === 'owner'
              ? raw.generatedFiles[pointer]
              : location === 'intent'
                ? raw.publication
                : raw;
    target.ownerMetadata = 'Must not be discarded';
    fs.writeFileSync(path, JSON.stringify(raw));
    const before = tree(root);
    expect(() => materializeManager(root)).toThrow('Unrecognized key');
    expect(tree(root)).toEqual(before);
    expect(checkManager(root).ok).toBe(false);
  },
);

it.each(['source-file', 'source-total', 'source-count', 'plan-count', 'plan-total'])(
  'bounds %s without creating a publication',
  (caseName) => {
    const root = project();
    const plan = preview(root);
    const before = fs.readFileSync(join(root, '.revealui/manager.json'), 'utf8');
    if (caseName === 'source-file') {
      put(root, custom, 'x'.repeat(MANAGER_MAX_FILE_BYTES + 1));
      expect(() => preview(root)).toThrow('file byte limit');
    }
    if (caseName === 'source-total') {
      for (let index = 0; index < 5; index++)
        put(root, `.revealui/content/rules/large-${index}.md`, 'x'.repeat(MANAGER_MAX_FILE_BYTES));
      expect(() => preview(root)).toThrow('total byte limit');
    }
    if (caseName === 'source-count') {
      for (let index = 0; index < MANAGER_MAX_ENTRIES; index++)
        put(root, `.revealui/content/rules/count-${index}.md`, '');
      expect(() => preview(root)).toThrow('entry limit');
    }
    if (caseName === 'plan-count') {
      plan.unclaimedPaths = Array.from({ length: MANAGER_MAX_ENTRIES + 1 }, () => pointer);
      expect(() => managerTransitionSha256(plan)).toThrow('entry limit');
    }
    if (caseName === 'plan-total') {
      const file = plan.files[0];
      if (!file) throw new Error('Missing fixture output');
      plan.files = Array.from({ length: 33 }, () => ({
        ...file,
        after: { sha256: '0'.repeat(64), text: 'x'.repeat(1024 * 1024) },
      }));
      expect(() => managerTransitionSha256(plan)).toThrow('total byte limit');
    }
    expect(fs.readFileSync(join(root, '.revealui/manager.json'), 'utf8')).toBe(before);
    expect(loadManager(root).publication).toBeUndefined();
  },
);

it('serializes concurrent review application so exactly one writer publishes', async () => {
  const root = project();
  const plan = preview(root);
  const path = join(root, 'review.json');
  fs.writeFileSync(path, JSON.stringify(plan));
  const manager = new URL('../manager/index.ts', import.meta.url).href;
  const loader = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
  const script = `
    const {readFileSync} = await import('node:fs');
    const manager = await import(process.argv[1]);
    try { manager.applyManagerTransition(process.argv[2], JSON.parse(readFileSync(process.argv[3], 'utf8')), process.argv[4]); }
    catch (error) { process.stderr.write(error.message); process.exitCode = 1; }
  `;
  const results = await Promise.all(
    Array.from(
      { length: 2 },
      () =>
        new Promise<{ code: number | null; stderr: string }>((done, reject) => {
          const child = spawn(
            process.execPath,
            [
              '--import',
              loader,
              '--input-type=module',
              '-e',
              script,
              manager,
              root,
              path,
              managerTransitionSha256(plan),
            ],
            {
              stdio: ['ignore', 'ignore', 'pipe'],
              timeout: 15000,
            },
          );
          let stderr = '';
          child.stderr.on('data', (chunk) => {
            stderr += chunk;
          });
          child.on('error', reject);
          child.on('close', (code) => done({ code, stderr }));
        }),
    ),
  );
  expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
  expect(results.find((result) => result.code === 1)?.stderr).toMatch(/changed|existing unowned/);
  expect(checkManager(root).errors).toEqual([]);
}, 20000);
