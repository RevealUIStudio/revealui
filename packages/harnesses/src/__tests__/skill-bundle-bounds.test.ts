import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { skillBundleFiles, skillFileHash } from '../content/skill-bundles.js';
import { ManagerSchema, writeManager } from '../manager/index.js';

vi.mock('node:fs', async (original) => {
  const module = await original<typeof import('node:fs')>();
  return {
    ...module,
    lstatSync: vi.fn(module.lstatSync),
    fstatSync: vi.fn(module.fstatSync),
    readSync: vi.fn(module.readSync),
  };
});
const roots: string[] = [];
afterEach(() => {
  vi.mocked(fs.lstatSync).mockRestore();
  vi.mocked(fs.fstatSync).mockRestore();
  vi.mocked(fs.readSync).mockClear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it.each(['lstat', 'fstat'])(
  'bounds actual resource reads when a file grows after %s',
  (boundary) => {
    const root = fs.mkdtempSync(join(tmpdir(), 'revealui-bundle-bound-'));
    roots.push(root);
    const files = {
      'SKILL.md': 'Fixture',
      'agents/openai.yaml': 'policy:\n  allow_implicit_invocation: false\n',
      'resource.txt': 'X',
    };
    const config = ManagerSchema.parse({
      skillBundles: [
        {
          id: 'revealui-recover',
          repository: 'revskills',
          revision: 'a'.repeat(40),
          files: Object.fromEntries(
            Object.entries(files).map(([path, body]) => [path, skillFileHash(body)]),
          ),
        },
      ],
    });
    writeManager(root, config);
    const directory = join(root, '.revealui/content/skills/revealui-recover');
    for (const [path, body] of Object.entries(files)) {
      fs.mkdirSync(dirname(join(directory, path)), { recursive: true });
      fs.writeFileSync(join(directory, path), body);
    }
    const target = join(directory, 'resource.txt');
    const inode = fs.lstatSync(target).ino;
    let grew = false;
    if (boundary === 'lstat') {
      const original = vi.mocked(fs.lstatSync).getMockImplementation()!;
      vi.mocked(fs.lstatSync).mockImplementation((path) => {
        const result = original(path);
        if (String(path) === target && !grew) {
          grew = true;
          fs.writeFileSync(target, Buffer.alloc(2 * 1024 * 1024));
        }
        return result;
      });
    } else {
      const original = vi.mocked(fs.fstatSync).getMockImplementation()!;
      vi.mocked(fs.fstatSync).mockImplementation((fd) => {
        const result = original(fd);
        if (result.ino === inode && !grew) {
          grew = true;
          fs.writeFileSync(target, Buffer.alloc(2 * 1024 * 1024));
        }
        return result;
      });
    }
    expect(() => skillBundleFiles(root, config)).toThrow('resource bound exceeded');
    expect(grew).toBe(true);
    expect(
      vi
        .mocked(fs.readSync)
        .mock.calls.every((call) => typeof call[3] === 'number' && call[3] <= 65536),
    ).toBe(true);
  },
);
