import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { listSkillCatalog, writeManagerAdapterContent } from '../content/index.js';
import {
  checkManager,
  loadManager,
  ManagerSchema,
  materializeManager,
  writeManager,
} from '../manager/index.js';

vi.mock('node:fs', async (original) => {
  const module = await original<typeof import('node:fs')>();
  return { ...module, renameSync: vi.fn(module.renameSync) };
});
const roots: string[] = [];
afterEach(() => {
  vi.mocked(fs.renameSync).mockRestore();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function project() {
  const root = fs.mkdtempSync(join(tmpdir(), 'revealui-manager-publication-'));
  roots.push(root);
  writeManager(root, ManagerSchema.parse({ adapters: [{ id: 'revdev' }] }));
  return root;
}
function interrupt(
  root: string,
  point: 'first-file' | 'middle-file' | 'finalize' | 'setup-file' | 'codex-file',
) {
  const rename = fs.renameSync;
  const original = vi.mocked(rename).getMockImplementation()!;
  let content = 0;
  let manager = 0;
  vi.mocked(rename).mockImplementation((from, to) => {
    const path = String(to);
    if (path.startsWith(join(root, '.revealui/content/'))) content++;
    if (path === join(root, '.revealui/manager.json')) manager++;
    if (
      (point === 'first-file' && content === 1) ||
      (point === 'middle-file' && content === 4) ||
      (point === 'finalize' && manager === 2) ||
      (point === 'setup-file' && path === join(root, '.revealui/adapters/revdev.md')) ||
      (point === 'codex-file' && path.startsWith(join(root, '.agents/skills/')))
    )
      throw new Error('Injected interruption');
    return original(from, to);
  });
  expect(() => writeManagerAdapterContent(root)).toThrow('Injected interruption');
  vi.mocked(rename).mockImplementation(original);
}

it.each(['first-file', 'middle-file', 'finalize', 'setup-file'] as const)(
  'reports incomplete delivery and resumes the same plan after interruption at %s',
  (point) => {
    const root = project();
    interrupt(root, point);
    expect(loadManager(root).publication).toBeDefined();
    expect(checkManager(root).ok).toBe(false);
    expect(() => listSkillCatalog({ projectRoot: root })).toThrow('publication incomplete');
    writeManagerAdapterContent(root);
    expect(loadManager(root).publication).toBeUndefined();
    expect(checkManager(root).errors).toEqual([]);
  },
);

it('rejects a changed config during a pending plan without replacing the intent', () => {
  const root = project();
  interrupt(root, 'middle-file');
  const pending = loadManager(root);
  writeManager(root, { ...pending, name: 'Changed during interruption' });
  expect(() => writeManagerAdapterContent(root)).toThrow('conflicts with requested plan');
  expect(loadManager(root).publication).toEqual(pending.publication);
});

it('preserves a modified file during pending retry', () => {
  const root = project();
  interrupt(root, 'middle-file');
  const path = Object.keys(loadManager(root).generatedFiles)[0]!;
  fs.writeFileSync(join(root, path), 'owner edit');
  expect(() => writeManagerAdapterContent(root)).toThrow('ownership conflict');
  expect(fs.readFileSync(join(root, path), 'utf8')).toBe('owner edit');
});

it('never adopts an unowned matching generated skill', () => {
  const root = project();
  writeManagerAdapterContent(root);
  const config = loadManager(root);
  const path = Object.keys(config.generatedFiles).find((path) => path.endsWith('/SKILL.md'))!;
  const body = fs.readFileSync(join(root, path), 'utf8');
  delete config.generatedFiles[path];
  writeManager(root, config);
  expect(() => writeManagerAdapterContent(root)).toThrow('ownership conflict');
  expect(fs.readFileSync(join(root, path), 'utf8')).toBe(body);
  expect(loadManager(root).publication).toBeUndefined();
});

it('serializes actual concurrent materialization without losing ownership or leaving intent', async () => {
  const root = project();
  const manager = new URL('../manager/index.ts', import.meta.url).href;
  const content = new URL('../content/write-manager-adapters.ts', import.meta.url).href;
  const loader = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
  const script = `
    const manager = await import(process.argv[1]);
    const content = await import(process.argv[2]);
    manager.materializeManager(process.argv[3]);
    content.writeManagerAdapterContent(process.argv[3]);
  `;
  const results = await Promise.all(
    Array.from(
      { length: 2 },
      () =>
        new Promise<{ code: number | null; stderr: string }>((done, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', loader, '--input-type=module', '-e', script, manager, content, root],
            {
              stdio: ['ignore', 'ignore', 'pipe'],
              timeout: 10000,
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
  expect(results).toEqual([
    { code: 0, stderr: '' },
    { code: 0, stderr: '' },
  ]);
  expect(loadManager(root).publication).toBeUndefined();
  expect(checkManager(root).errors).toEqual([]);
}, 15000);

it('keeps both shared and selected Codex publication incomplete until the same full plan resumes', () => {
  const root = project();
  writeManager(root, ManagerSchema.parse({ adapters: [{ id: 'codex' }, { id: 'revdev' }] }));
  interrupt(root, 'codex-file');
  expect(loadManager(root).publication).toBeDefined();
  const ledger = JSON.parse(
    fs.readFileSync(join(root, '.revealui/adapters/codex-files.json'), 'utf8'),
  );
  expect(ledger.publication).toBeDefined();
  expect(() => listSkillCatalog({ projectRoot: root })).toThrow('publication incomplete');
  materializeManager(root);
  expect(loadManager(root).publication).toBeUndefined();
  expect(checkManager(root).errors).toEqual([]);
});
