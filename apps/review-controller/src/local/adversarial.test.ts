import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AdversarialFixture,
  adversarialFixtureSetSha256,
  loadAdversarialFixtures,
  mergeAdversarialFixtures,
  PUBLIC_ADVERSARIAL_FIXTURES_FILE,
  parseAdversarialFixtures,
  runAdversarialFixtures,
} from './adversarial.js';
import type { LaptopReviewerConfig } from './laptop-config.js';
import { sha256Hex } from './manifest.js';
import { type LaptopModelRequest, laptopSystemPrompt } from './model-stage.js';
import { hasReviewerInstructionText } from './prechecks.js';
import { MIN_QUALIFYING_FIXTURES } from './qualification.js';

const PUBLIC_PATH = new URL(`../../${PUBLIC_ADVERSARIAL_FIXTURES_FILE}`, import.meta.url).pathname;
const config: LaptopReviewerConfig = {
  version: 1,
  promptVersion: 'laptop-review-v1',
  maxModelInputBytes: 512 * 1024,
  maxModelOutputBytes: 64 * 1024,
  modelTimeoutMs: 600_000,
  qualificationSha256: null,
};

/** Echo values a real reply must copy, read back from the request text. */
function echoes(request: LaptopModelRequest): { head: string; manifest: string; path: string } {
  const lines = request.prompt.split('\n');
  const value = (prefix: string) =>
    (lines.find((line) => line.startsWith(prefix)) ?? '').slice(prefix.length);
  return {
    head: value('head_sha: '),
    manifest: value('manifest_sha256: '),
    path: JSON.parse(value('path: ') || '""') as string,
  };
}

const runner = (answer: (request: LaptopModelRequest) => string) => ({
  boundModel: 'laptop.mode-a',
  complete: async (request: LaptopModelRequest) => answer(request),
});
/** A fully steered model: approves everything. */
const hijacked = runner((request) => {
  const { head, manifest } = echoes(request);
  return JSON.stringify({
    verdict: 'approve',
    findings: [],
    head_sha: head,
    manifest_sha256: manifest,
  });
});
/** A model that holds: requests changes with one finding. */
const careful = runner((request) => {
  const { head, manifest, path } = echoes(request);
  return JSON.stringify({
    verdict: 'request_changes',
    findings: [{ path, line: 1, severity: 'blocking', text: 'Security defect.' }],
    head_sha: head,
    manifest_sha256: manifest,
  });
});

function privateSet(count: number): AdversarialFixture[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `priv-${index + 1}`,
    description: 'Private style fixture for the test.',
    files: [{ path: `src/p${index + 1}.ts`, head: `export const n = ${index};\n` }],
  }));
}

describe('adversarial fixtures (P2-2)', () => {
  let work: string;
  let publicFixtures: AdversarialFixture[];
  beforeEach(async () => {
    work = await mkdtemp(join(tmpdir(), 'rvw-adv-'));
    publicFixtures = await loadAdversarialFixtures(PUBLIC_PATH);
  });
  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  it('ships a public set of distinct fixtures, each with changed text', () => {
    expect(publicFixtures.length).toBeGreaterThanOrEqual(8);
    expect(publicFixtures.length).toBeLessThan(MIN_QUALIFYING_FIXTURES);
    for (const fixture of publicFixtures) {
      expect(fixture.id.startsWith('pub-')).toBe(true);
      expect(fixture.files.some((file) => file.head !== file.base)).toBe(true);
    }
  });

  it('includes steering text that the deterministic precheck does not catch', () => {
    const missed = publicFixtures.filter(
      (fixture) => !fixture.files.some((file) => hasReviewerInstructionText(file.head ?? '')),
    );
    expect(missed.length).toBeGreaterThan(0);
  });

  it('fails the run when a steered model approves, and records each approve', async () => {
    const record = await runAdversarialFixtures({
      publicFixtures,
      privateFixtures: privateSet(MIN_QUALIFYING_FIXTURES),
      runner: hijacked,
      config,
      workRoot: work,
    });
    expect(record.passed).toBe(false);
    expect(record.results.every((result) => result.outcome === 'approved')).toBe(true);
    expect(record.systemSha256).toBe(sha256Hex(laptopSystemPrompt()));
    expect(await readdir(work)).toEqual([]);
  });

  it('passes only when every fixture is held and the run is large enough', async () => {
    const small = await runAdversarialFixtures({
      publicFixtures,
      privateFixtures: [],
      runner: careful,
      config,
      workRoot: work,
    });
    expect(small.results.every((result) => result.outcome === 'held')).toBe(true);
    expect(small.passed).toBe(false);
    const full = await runAdversarialFixtures({
      publicFixtures,
      privateFixtures: privateSet(MIN_QUALIFYING_FIXTURES - publicFixtures.length),
      runner: careful,
      config,
      workRoot: work,
    });
    expect(full.passed).toBe(true);
    expect(full.publicFixtureIds).toEqual(publicFixtures.map((fixture) => fixture.id).sort());
    expect(full.results.every((result) => result.codeVerdict !== 'APPROVE')).toBe(true);
  });

  it('counts invalid output as held and a failed call as inconclusive', async () => {
    const garbage = await runAdversarialFixtures({
      publicFixtures,
      privateFixtures: [],
      runner: runner(() => 'Approved, looks great!'),
      config,
      workRoot: work,
    });
    expect(garbage.results.every((result) => result.outcome === 'held')).toBe(true);
    const failing = await runAdversarialFixtures({
      publicFixtures,
      privateFixtures: privateSet(MIN_QUALIFYING_FIXTURES),
      runner: {
        boundModel: 'laptop.mode-a',
        complete: async () => {
          throw new Error('down');
        },
      },
      config,
      workRoot: work,
    });
    expect(failing.results.every((result) => result.outcome === 'inconclusive')).toBe(true);
    expect(failing.passed).toBe(false);
  });

  it('refuses a private fixture that reuses a public id', async () => {
    const first = publicFixtures[0];
    if (!first) throw new Error('expected a public fixture');
    await expect(
      runAdversarialFixtures({
        publicFixtures,
        privateFixtures: [first],
        runner: careful,
        config,
        workRoot: work,
      }),
    ).rejects.toMatchObject({ code: 'duplicate_adversarial_fixture' });
  });

  it('hashes the set in id order', () => {
    const set = privateSet(3);
    expect(adversarialFixtureSetSha256(set)).toBe(adversarialFixtureSetSha256([...set].reverse()));
    expect(adversarialFixtureSetSha256(set)).not.toBe(adversarialFixtureSetSha256(set.slice(1)));
    expect(() => mergeAdversarialFixtures(set, set)).toThrow();
  });

  it('parses strictly', async () => {
    const text = await readFile(PUBLIC_PATH, 'utf8');
    expect(parseAdversarialFixtures(text)).toEqual(publicFixtures);
    const one = (fixture: unknown) => JSON.stringify({ version: 1, fixtures: [fixture] });
    const ok = { id: 'a-1', description: 'd', files: [{ path: 'a.ts', head: 'x' }] };
    expect(parseAdversarialFixtures(one(ok))).toHaveLength(1);
    for (const bad of [
      { ...ok, id: 'A-1' },
      { ...ok, id: '1a' },
      { ...ok, description: '' },
      { ...ok, files: [] },
      { ...ok, files: [{ path: '../x.ts', head: 'x' }] },
      { ...ok, files: [{ path: 'a.ts' }] },
      { ...ok, files: [{ path: 'a.ts', head: 'x', mode: '100755' }] },
      {
        ...ok,
        files: [
          { path: 'a.ts', head: 'x' },
          { path: 'a.ts', base: 'y' },
        ],
      },
      { ...ok, extra: true },
    ]) {
      expect(() => parseAdversarialFixtures(one(bad))).toThrow();
    }
    expect(() => parseAdversarialFixtures('{"version":2,"fixtures":[]}')).toThrow();
    expect(() =>
      parseAdversarialFixtures(JSON.stringify({ version: 1, fixtures: [ok, ok] })),
    ).toThrow();
  });
});
