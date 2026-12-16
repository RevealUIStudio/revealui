import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCodingTools, WRITE_CAPABLE_CODING_TOOLS } from '../../../tools/coding/index.js';

const ROOT = join(process.cwd(), 'tmp-test-hosted-gate');

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe('createCodingTools on a hosted (Vercel) runtime', () => {
  it('never returns write or shell tools, even when include asks for them', () => {
    vi.stubEnv('VERCEL', '1');
    const tools = createCodingTools({
      projectRoot: ROOT,
      include: [
        'file_read',
        'file_write',
        'file_edit',
        'shell_exec',
        'git_ops',
        'test_runner',
        'lint_fix',
      ],
    });
    const names = tools.map((t) => t.name);
    expect(names).toEqual(['file_read']);
    for (const name of WRITE_CAPABLE_CODING_TOOLS) expect(names).not.toContain(name);
  });

  it('never returns write or shell tools when include is omitted', () => {
    vi.stubEnv('VERCEL', '1');
    const names = createCodingTools({ projectRoot: ROOT }).map((t) => t.name);
    for (const name of WRITE_CAPABLE_CODING_TOOLS) expect(names).not.toContain(name);
    expect(names).toEqual(
      expect.arrayContaining(['file_read', 'file_glob', 'file_grep', 'project_context']),
    );
  });

  it('keeps the full set off Vercel (self-host and CLI unchanged)', () => {
    vi.stubEnv('VERCEL', '');
    const names = createCodingTools({ projectRoot: ROOT }).map((t) => t.name);
    for (const name of WRITE_CAPABLE_CODING_TOOLS) expect(names).toContain(name);
  });
});
