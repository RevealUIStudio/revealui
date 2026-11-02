import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  confirmTmpscript,
  loadManifest,
  pendingEntries,
  registerTmpscript,
  sweepTmpscript,
} from '../tmpscript/index.js';

const roots: string[] = [];
function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'revealui-tmpscript-'));
  roots.push(dir);
  const filePath = join(dir, 'helper.sh');
  writeFileSync(filePath, '#!/bin/sh\necho ok\n');
  return {
    dir,
    filePath,
    controlPath: join(dir, 'manifest.json'),
    legacyPath: join(dir, 'old.json'),
  };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('external temp records', () => {
  it('registers pending provenance', () => {
    const paths = tempStore();
    const e = registerTmpscript(
      { path: paths.filePath, purpose: 'diagnostic fixture', validate: 'true' },
      paths,
    );
    expect(e.status).toBe('pending');
    expect(pendingEntries(loadManifest(paths))).toHaveLength(1);
  });

  it('retains occupied paths and never executes recorded validation', () => {
    const paths = tempStore();
    const marker = join(paths.dir, 'validation-ran');
    const e = registerTmpscript({ path: paths.filePath, validate: `touch '${marker}'` }, paths);
    const before = readFileSync(paths.filePath);
    expect(() => confirmTmpscript(e.id, paths)).toThrow(/custody.*unavailable/i);
    expect(readFileSync(paths.filePath)).toEqual(before);
    expect(existsSync(marker)).toBe(false);
    expect(pendingEntries(loadManifest(paths))).toHaveLength(1);
  });

  it('closes observed absence without claiming deletion or validation', () => {
    const paths = tempStore();
    const e = registerTmpscript({ path: paths.filePath, validate: 'false' }, paths);
    unlinkSync(paths.filePath); // Remove only this test-owned fixture.
    const closed = confirmTmpscript(e.id, paths);
    expect(closed.status).toBe('confirmed');
    expect(closed.absenceReceipt).toEqual({
      observedAbsentAt: expect.any(String),
      deletionPerformed: false,
      validationPerformed: false,
    });
  });

  it('does not treat a dangling symlink as absence', () => {
    const paths = tempStore();
    const e = registerTmpscript({ path: paths.filePath }, paths);
    unlinkSync(paths.filePath);
    symlinkSync(join(paths.dir, 'absent-target'), paths.filePath);
    expect(() => confirmTmpscript(e.id, paths)).toThrow(/custody.*unavailable/i);
    expect(pendingEntries(loadManifest(paths))).toHaveLength(1);
  });

  it('does not infer absence when the containing directory is unavailable', () => {
    const paths = tempStore();
    const directory = join(paths.dir, 'artifact-directory');
    mkdirSync(directory);
    const path = join(directory, 'artifact');
    writeFileSync(path, 'fixture');
    const e = registerTmpscript({ path }, paths);
    rmSync(directory, { recursive: true });
    expect(() => confirmTmpscript(e.id, paths)).toThrow(/custody.*unavailable/i);
    expect(pendingEntries(loadManifest(paths))).toHaveLength(1);
  });

  it('retains an expired occupied entry and its bytes', () => {
    const paths = tempStore();
    registerTmpscript({ path: paths.filePath }, paths);
    const m = loadManifest(paths);
    m.entries[0]!.created = '2000-01-01T00:00:00.000Z';
    writeFileSync(paths.controlPath, JSON.stringify(m));
    const r = sweepTmpscript(paths);
    expect(r.removedFiles).toBe(0);
    expect(r.prunedEntries).toBe(0);
    expect(r.retainedEntries).toBe(1);
    expect(existsSync(paths.filePath)).toBe(true);
    expect(pendingEntries(loadManifest(paths))).toHaveLength(1);
  });

  it('retains a later replacement at a previously closed path', () => {
    const paths = tempStore();
    const e = registerTmpscript({ path: paths.filePath }, paths);
    unlinkSync(paths.filePath);
    confirmTmpscript(e.id, paths);
    writeFileSync(paths.filePath, 'replacement');
    const r = sweepTmpscript(paths);
    expect(r.retainedEntries).toBe(1);
    expect(readFileSync(paths.filePath, 'utf8')).toBe('replacement');
    expect(loadManifest(paths).entries).toHaveLength(1);
    expect(() => confirmTmpscript(e.id, paths)).toThrow(/custody.*unavailable/i);
  });

  it('retains historical confirmed evidence without an absence receipt', () => {
    const paths = tempStore();
    const e = registerTmpscript({ path: paths.filePath }, paths);
    writeFileSync(
      paths.controlPath,
      JSON.stringify({
        version: 1,
        entries: [{ ...e, status: 'confirmed', confirmed: '2000-01-01T00:00:00.000Z' }],
      }),
    );
    const r = sweepTmpscript(paths);
    expect(r.prunedEntries).toBe(0);
    expect(r.retainedEntries).toBe(1);
    expect(existsSync(paths.filePath)).toBe(true);
    expect(loadManifest(paths).entries).toHaveLength(1);
  });

  it('does not import historical adapter state during a native read', () => {
    const paths = tempStore();
    writeFileSync(paths.legacyPath, JSON.stringify({ version: 1, entries: [{ id: 'old' }] }));
    expect(loadManifest(paths).entries).toEqual([]);
    expect(existsSync(paths.controlPath)).toBe(false);
  });
});
