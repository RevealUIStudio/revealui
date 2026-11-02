import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runTmpscriptCli } from '../tmpscript/cli.js';
import { registerTmpscript } from '../tmpscript/registry.js';

const store = vi.hoisted(() => ({ path: '' }));
vi.mock('../tmpscript/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmpscript/paths.js')>()),
  controlManifestPath: () => store.path,
}));
let root: string;
let artifact: string;
let output: string;
let errors: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'revealui-tmpscript-cli-'));
  store.path = join(root, 'manifest.json');
  artifact = join(root, 'helper');
  writeFileSync(artifact, 'preserve');
  output = '';
  errors = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += chunk;
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    errors += chunk;
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('returns failure and retained wording for an occupied confirm and sweep', () => {
  const entry = registerTmpscript({ path: artifact });
  expect(runTmpscriptCli(['confirm', entry.id])).toBe(1);
  expect(errors).toContain('custody unavailable');
  expect(output).not.toContain('cleaned');
  expect(runTmpscriptCli(['sweep'])).toBe(1);
  expect(output).toContain('1 retained with custody unavailable');
  expect(output).toContain('no deletion performed');
});

it('reports absence without claiming validation or cleanup', () => {
  const entry = registerTmpscript({ path: artifact, validate: 'false' });
  unlinkSync(artifact);
  expect(runTmpscriptCli(['confirm', entry.id])).toBe(0);
  expect(output).toContain('observed absent; no deletion or validation performed');
});
