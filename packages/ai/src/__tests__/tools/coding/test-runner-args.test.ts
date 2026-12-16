import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureSafety } from '../../../tools/coding/safety.js';
import { buildTestCommand, isSafeArg, testRunnerTool } from '../../../tools/coding/test-runner.js';

const ROOT = join(process.cwd(), 'tmp-test-runner-args');

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  configureSafety({ projectRoot: ROOT });
  writeFileSync(
    join(ROOT, 'package.json'),
    JSON.stringify({ devDependencies: { vitest: '^2.0.0' } }),
  );
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const METACHARACTER_INPUTS = [
  'a.test.ts; rm -rf /',
  'a.test.ts && id',
  'a.test.ts || id',
  'a.test.ts | cat',
  '$(id)',
  '`id`',
  'a.test.ts > /tmp/x',
  'a.test.ts < /etc/passwd',
  'a b.test.ts',
  'a.test.ts\nid',
  'a"b',
  "a'b",
  '*.ts',
  'a.test.ts#x',
  '--config=evil.js',
  '-t',
  '../outside.test.ts',
  'src/../../outside.test.ts',
];

describe('test_runner argument validation', () => {
  it('accepts plain relative paths and names', () => {
    for (const ok of ['src/a.test.ts', 'a.test.ts', '@scope/pkg/x.test.ts', 'my-test_1']) {
      expect(isSafeArg(ok)).toBe(true);
    }
  });

  for (const bad of METACHARACTER_INPUTS) {
    it(`buildTestCommand rejects file=${JSON.stringify(bad)}`, () => {
      for (const framework of ['vitest', 'jest', 'mocha', 'unknown'] as const) {
        expect(buildTestCommand(framework, bad, undefined).ok).toBe(false);
      }
    });

    it(`buildTestCommand rejects grep=${JSON.stringify(bad)}`, () => {
      expect(buildTestCommand('jest', undefined, bad).ok).toBe(false);
    });

    it(`tool refuses file=${JSON.stringify(bad)} without spawning anything`, async () => {
      const result = await testRunnerTool.execute({ file: bad, timeout: 2000 });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Invalid file argument/);
      expect(result.data).toBeUndefined();
    });
  }

  it('passes arguments as an argument vector, never through a shell string', () => {
    const built = buildTestCommand('vitest', 'src/a.test.ts', 'name');
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.command.file).toBe('npx');
      expect(built.command.args).toEqual([
        'vitest',
        'run',
        'src/a.test.ts',
        '--reporter=verbose',
        '--no-color',
      ]);
    }
  });

  it('keeps the display command for detected frameworks', () => {
    const built = buildTestCommand('jest', 'a.test.ts', 'works');
    expect(built.ok && built.command.display).toContain('jest');
    expect(built.ok && built.command.args).toEqual(
      expect.arrayContaining(['-t', 'works', '--forceExit']),
    );
  });
});
