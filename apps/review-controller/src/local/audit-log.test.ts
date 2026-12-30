import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AUDIT_GENESIS,
  appendAuditEntry,
  auditEntryHash,
  encodeAuditLine,
  isValidAuditFields,
  type LaptopAuditFields,
  readAuditChainHead,
  verifyAuditChain,
} from './audit-log.js';

const fields = (overrides: Partial<LaptopAuditFields> = {}): LaptopAuditFields => ({
  version: 1,
  time: '2026-12-11T08:00:00.000Z',
  repository: 'RevealUIStudio/revealui',
  pullRequest: 42,
  headSha: '1'.repeat(40),
  baseSha: '2'.repeat(40),
  manifestSha256: '3'.repeat(64),
  model: 'laptop.mode-a',
  promptVersion: 'laptop-review-v1',
  bodyVersion: 1,
  verdict: 'APPROVE',
  event: 'COMMENT',
  qualified: false,
  findingCount: 0,
  rules: [],
  codes: [],
  round: 0,
  reviewId: 7,
  outcome: 'posted',
  reason: null,
  ...overrides,
});

function chain(count: number): string {
  let prev = AUDIT_GENESIS;
  let text = '';
  for (let index = 0; index < count; index++) {
    const { line, hash } = encodeAuditLine(prev, fields({ pullRequest: index + 1 }));
    text += line;
    prev = hash;
  }
  return text;
}

describe('hash chained audit log', () => {
  it('chains each line to the one before it, starting from the genesis sentinel', () => {
    const text = chain(3);
    const lines = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines[0].prev).toBe(AUDIT_GENESIS);
    expect(lines[1].prev).toBe(lines[0].hash);
    expect(lines[2].prev).toBe(lines[1].hash);
    const { prev: _prev, hash, ...rest } = lines[0];
    expect(hash).toBe(auditEntryHash(AUDIT_GENESIS, rest));
    expect(verifyAuditChain(text)).toMatchObject({ ok: true, head: lines[2].hash, count: 3 });
    expect(verifyAuditChain('')).toMatchObject({ ok: true, head: AUDIT_GENESIS, count: 0 });
  });

  it('detects an edited, removed, reordered, injected or truncated line', () => {
    const text = chain(3);
    const lines = text.trimEnd().split('\n');
    const edited = text.replace('"pullRequest":2', '"pullRequest":9');
    expect(verifyAuditChain(edited)).toMatchObject({ ok: false, line: 2, reason: 'bad_hash' });
    expect(verifyAuditChain(`${lines[0]}\n${lines[2]}\n`)).toMatchObject({
      ok: false,
      line: 2,
      reason: 'bad_prev',
    });
    expect(verifyAuditChain(`${lines[1]}\n${lines[0]}\n${lines[2]}\n`)).toMatchObject({
      ok: false,
      line: 1,
    });
    expect(verifyAuditChain(text.slice(0, -5))).toMatchObject({
      ok: false,
      reason: 'partial_line',
    });
    expect(verifyAuditChain(`${text}not json\n`)).toMatchObject({ ok: false, reason: 'not_json' });
    const pretty = `${JSON.stringify(JSON.parse(lines[0] ?? ''), null, 1)
      .split('\n')
      .join('')}\n`;
    expect(verifyAuditChain(pretty)).toMatchObject({ ok: false, reason: 'not_canonical' });
    const extra = JSON.parse(lines[0] ?? '');
    extra.note = 'x';
    expect(verifyAuditChain(`${JSON.stringify(extra)}\n`)).toMatchObject({
      ok: false,
      reason: 'bad_fields',
    });
  });

  it('refuses free text or a bad shape in any field', () => {
    expect(isValidAuditFields(fields())).toBe(true);
    for (const bad of [
      { reason: 'Some free text' },
      { reason: 'token ghp_x' },
      { rules: ['ok', 'Not OK'] },
      { codes: ['a-b'] },
      { model: 'has space' },
      { headSha: 'xyz' },
      { manifestSha256: 'A'.repeat(64) },
      { time: '2026-12-11' },
      { pullRequest: 0 },
      { reviewId: -1 },
      { outcome: 'other' },
      { verdict: 'approve' },
      { repository: 'a/b/c' },
    ] as Partial<LaptopAuditFields>[])
      expect(isValidAuditFields(fields(bad))).toBe(false);
    expect(() => encodeAuditLine(AUDIT_GENESIS, fields({ reason: 'Free text' }))).toThrow();
    expect(() => encodeAuditLine('x', fields())).toThrow();
  });

  describe('on disk', () => {
    let root: string;
    let path: string;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'rvw-audit-'));
      path = join(root, 'audit.jsonl');
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('appends chained lines and returns the head', async () => {
      const first = await appendAuditEntry(path, fields());
      const second = await appendAuditEntry(path, fields({ outcome: 'skipped', reviewId: null }));
      const text = await readFile(path, 'utf8');
      expect(verifyAuditChain(text)).toMatchObject({ ok: true, head: second, count: 2 });
      expect(JSON.parse(text.split('\n')[1] ?? '').prev).toBe(first);
      expect(await readAuditChainHead(path)).toEqual({ head: second, count: 2 });
    });

    it('never extends a broken chain', async () => {
      await appendAuditEntry(path, fields());
      const text = await readFile(path, 'utf8');
      await writeFile(path, text.replace('"reviewId":7', '"reviewId":8'), { mode: 0o600 });
      await expect(appendAuditEntry(path, fields())).rejects.toMatchObject({
        code: 'audit_log_chain_broken',
      });
      expect((await readFile(path, 'utf8')).split('\n').length).toBe(2);
      await writeFile(path, Buffer.from([0xff, 0x0a]), { mode: 0o600 });
      await expect(readAuditChainHead(path)).rejects.toMatchObject({
        code: 'audit_log_chain_broken',
      });
    });
  });
});
