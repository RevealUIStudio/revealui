import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadManifest, saveManifest, updateManifest } from '../tmpscript/store.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'revealui-store-'));
  roots.push(root);
  return {
    root,
    controlPath: join(root, 'native', 'manifest.json'),
    legacyPath: join(root, 'old.json'),
  };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('native temp registry reads', () => {
  it.each([true, false])(
    'rejects a redirected native parent, including missing state (populated=%s)',
    (populated) => {
      const paths = fixture();
      const historical = join(paths.root, 'historical-store');
      mkdirSync(historical);
      if (populated)
        writeFileSync(
          join(historical, 'manifest.json'),
          JSON.stringify({ version: 1, entries: [] }),
        );
      symlinkSync(historical, join(paths.root, 'native'), 'dir');
      expect(() => loadManifest(paths)).toThrow('unavailable');
      expect(existsSync(join(historical, 'manifest.json'))).toBe(populated);
      const nested = { controlPath: join(paths.root, 'native', 'missing', 'manifest.json') };
      expect(() => loadManifest(nested)).toThrow('unavailable');
      expect(existsSync(join(historical, 'missing'))).toBe(false);
    },
  );
  it('reports unavailable native state instead of treating it as empty', () => {
    const paths = fixture();
    mkdirSync(join(paths.root, 'native'));
    mkdirSync(paths.controlPath);
    expect(() => loadManifest(paths)).toThrow('unavailable');
  });
  it('reports malformed native state without overwriting it or reading a fallback', () => {
    const paths = fixture();
    mkdirSync(join(paths.root, 'native'));
    writeFileSync(paths.controlPath, '{broken');
    writeFileSync(paths.legacyPath, JSON.stringify({ version: 1, entries: [{ id: 'old' }] }));
    expect(() => loadManifest(paths)).toThrow();
    expect(readFileSync(paths.controlPath, 'utf8')).toBe('{broken');
  });

  it('does not migrate a missing native registry during a read', () => {
    const paths = fixture();
    writeFileSync(paths.legacyPath, JSON.stringify({ version: 1, entries: [{ id: 'old' }] }));
    expect(loadManifest(paths).entries).toEqual([]);
    expect(existsSync(paths.controlPath)).toBe(false);
    expect(existsSync(join(paths.root, 'native'))).toBe(false);
  });

  it.each([
    { version: 2, entries: [] },
    { version: 1, entries: [{ id: 'incomplete' }] },
    { version: 1, entries: 'invalid' },
  ])('rejects unsupported or incomplete manifests: %j', (manifest) => {
    const paths = fixture();
    mkdirSync(join(paths.root, 'native'));
    const bytes = JSON.stringify(manifest);
    writeFileSync(paths.controlPath, bytes);
    expect(() => loadManifest(paths)).toThrow();
    expect(readFileSync(paths.controlPath, 'utf8')).toBe(bytes);
  });
});

describe('native manifest update conflicts', () => {
  it('rejects an unloaded clone and leaves native bytes unchanged', () => {
    const paths = fixture();
    const original = loadManifest(paths);
    expect(() => saveManifest(structuredClone(original), paths)).toThrow('loaded');
    expect(existsSync(paths.controlPath)).toBe(false);
  });

  it('leaves native bytes unchanged when a transaction throws', () => {
    const paths = fixture();
    const original = loadManifest(paths);
    saveManifest(original, paths);
    const before = readFileSync(paths.controlPath);
    expect(() =>
      updateManifest((manifest) => {
        manifest.entries.length = 0;
        throw new Error('aborted');
      }, paths),
    ).toThrow('aborted');
    expect(readFileSync(paths.controlPath)).toEqual(before);
  });

  it('rejects redirected ancestors before creating descendants', () => {
    const paths = fixture();
    const outside = join(paths.root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(paths.root, 'alias'), 'dir');
    const redirected = { controlPath: join(paths.root, 'alias', 'new', 'manifest.json') };
    expect(() => updateManifest(() => {}, redirected)).toThrow();
    expect(existsSync(join(outside, 'new'))).toBe(false);
  });

  it('serializes actual independent process updates without lost records', async () => {
    const paths = fixture();
    const source = new URL('../tmpscript/store.ts', import.meta.url).href;
    const loader = new URL('../../../../node_modules/tsx/dist/loader.mjs', import.meta.url).href;
    const script = `
      const { updateManifest } = await import(process.argv[1]);
      for (let i = 0; i < 4; i++) updateManifest((manifest) => {
        manifest.entries.push({ id: process.pid + '-' + i, path: process.argv[2] + '.artifact-' + process.pid + '-' + i, purpose: 'fixture', validate: null, session: 'test', created: new Date().toISOString(), status: 'pending', confirmed: null });
      }, { controlPath: process.argv[2] });
    `;
    const results = await Promise.all(
      Array.from(
        { length: 5 },
        () =>
          new Promise<{ code: number | null; stderr: string }>((done, reject) => {
            const child = spawn(
              process.execPath,
              ['--import', loader, '--input-type=module', '-e', script, source, paths.controlPath],
              { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 },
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
    for (const result of results) expect(result, result.stderr).toEqual({ code: 0, stderr: '' });
    const manifest = loadManifest(paths);
    expect(manifest.entries).toHaveLength(20);
    expect(new Set(manifest.entries.map((entry) => entry.id)).size).toBe(20);
  }, 15_000);

  it('rejects a stale save without losing the other writer', () => {
    const paths = fixture();
    mkdirSync(join(paths.root, 'native'));
    writeFileSync(paths.controlPath, JSON.stringify({ version: 1, entries: [] }));
    const first = loadManifest(paths);
    const stale = loadManifest(paths);
    first.entries.push({
      id: 'first',
      path: join(paths.root, 'first'),
      purpose: '',
      validate: null,
      session: 'test',
      created: new Date().toISOString(),
      status: 'pending',
      confirmed: null,
    });
    saveManifest(first, paths);
    expect(() => saveManifest(stale, paths)).toThrow(/conflict/i);
    expect(loadManifest(paths).entries.map((entry) => entry.id)).toEqual(['first']);
  });

  it('creates only the configured native parent on an explicit write', () => {
    const paths = fixture();
    const manifest = loadManifest(paths);
    saveManifest(manifest, paths);
    expect(loadManifest(paths).entries).toEqual([]);
  });
});
