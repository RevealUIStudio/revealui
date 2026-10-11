import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findAnyUsage, scanDirectorySync } from '../audit-any-types.js';

const sourcePath = join(process.cwd(), 'apps/review-controller/src/audit-fixture.ts');

describe('explicit any type audit', () => {
  it('ignores property names, identifiers, comments, strings and regular expressions', () => {
    const source = [
      'const signal = AbortSignal.any([first, second]);',
      'expect.any(Number); z.any();',
      'const any = 1; const value = { any };',
      String.raw`const quoted = "escaped \" any : any";`,
      'const pattern = /any/;',
      '// parameter: any',
      '/* multiline',
      ' * value: any',
      ' */',
    ].join('\n');
    expect(findAnyUsage(sourcePath, source)).toEqual([]);
  });

  it('reports type annotations, assertions, generics and nested types at exact positions', () => {
    const source =
      'const value: any = input as any;\ntype Values = Record<string, any[]> | (() => any);';
    expect(findAnyUsage(sourcePath, source).map(({ line, column }) => ({ line, column }))).toEqual([
      { line: 1, column: 14 },
      { line: 1, column: 29 },
      { line: 2, column: 30 },
      { line: 2, column: 46 },
    ]);
    expect(findAnyUsage(sourcePath, source).every(({ category }) => category === 'avoidable')).toBe(
      true,
    );
  });

  it('finds actual types after strings/comments and inside template interpolations', () => {
    const source = [
      'const url = "https://example.test"; const value: any = input;',
      '/* prose */ const result = input as any;',
      `const template = \`any \${input as any} prose\`;`,
      'expect.any(Number); const typed: any = input;',
    ].join('\n');
    expect(findAnyUsage(sourcePath, source).map(({ line }) => line)).toEqual([1, 2, 3, 4]);
  });

  it('distinguishes JSX prose from type expressions embedded in JSX', () => {
    const source = '<div title="any">any person can use this {input as any}</div>';
    expect(findAnyUsage(sourcePath.replace('.ts', '.tsx'), source)).toHaveLength(1);
  });

  it('preserves the existing explicit suppression and test-mock classification', () => {
    expect(
      findAnyUsage(
        sourcePath,
        '// biome-ignore lint/suspicious/noExplicitAny: third-party\nconst value: any = input;',
      ),
    ).toEqual([]);
    expect(
      findAnyUsage(sourcePath.replace('.ts', '.test.ts'), 'const mock = input as any;')[0]
        ?.category,
    ).toBe('legitimate');
  });

  it('fails an unreadable required source instead of silently returning an empty audit', () => {
    expect(() => findAnyUsage(join(sourcePath, 'missing.ts'))).toThrow();
    expect(() => scanDirectorySync(join(sourcePath, 'missing-directory'))).toThrow();
  });
});
