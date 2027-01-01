/**
 * GAP-338 guard: a bound parameter used as a `generate_series` bound must be
 * cast. The overload resolves on the bound's type, and a driver that types a
 * bound as text makes `generate_series(1, $1)` fail with 42883.
 *
 * This is an AST check, not a text search: it parses every source file, visits
 * each template literal, and looks at the text around each `${...}` span.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');
const SCAN_ROOTS = [
  'packages/db/src',
  'packages/auth/src',
  'packages/core/src',
  'packages/security/src',
  'apps/server/src',
  'apps/admin/src',
];
const ALLOWED_CASTS = ['::int', '::integer', '::int4', '::bigint', '::int8'];
const CALL = 'generate_series(';

function parenDepthAfterCall(text: string): number {
  const start = text.lastIndexOf(CALL);
  if (start < 0) return 0;
  let depth = 1;
  for (let i = start + CALL.length; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (depth === 0) return 0;
  }
  return depth;
}

/** Returns one message per uncast `${...}` that sits inside a generate_series call. */
export function findUncastGenerateSeriesBounds(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];

  const check = (template: ts.TemplateExpression): void => {
    let before = template.head.text;
    template.templateSpans.forEach((span) => {
      if (parenDepthAfterCall(before) > 0) {
        const next = span.literal.text;
        const cast = ALLOWED_CASTS.find((c) => next.startsWith(c));
        // A cast must end at a non-identifier character (so ::intx is rejected).
        const nextIsWordChar = cast ? isIdentChar(next[cast.length]) : false;
        if (!cast || nextIsWordChar) {
          const { line } = file.getLineAndCharacterOfPosition(span.getStart(file));
          problems.push(`${fileName}:${line + 1} generate_series bound is not cast`);
        }
      }
      before += `?${span.literal.text}`;
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) check(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

function isIdentChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__' || name === '.next')
      continue;
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      sourceFiles(full, out);
    } else if ((name.endsWith('.ts') || name.endsWith('.tsx')) && !name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('generate_series bounds are cast (GAP-338)', () => {
  it('flags an uncast bound and accepts a cast one', () => {
    // hole() renders one template placeholder, so no fixture holds a literal dollar-brace string.
    const hole = (name: string, after = ''): string => `\${${name}}${after}`;
    const source = (body: string): string => `const q = sql\`${body}\`;`;
    const uncast = source(`SELECT 1 FROM generate_series(1, ${hole('n')})`);
    const cast = source(`SELECT 1 FROM generate_series(1, ${hole('n', '::int')})`);
    const wrongCast = source(`SELECT 1 FROM generate_series(1, ${hole('n', '::intx')})`);
    const outside = source(`SELECT ${hole('n')} FROM generate_series(1, 3) WHERE a = ${hole('m')}`);
    expect(findUncastGenerateSeriesBounds('a.ts', uncast)).toHaveLength(1);
    expect(findUncastGenerateSeriesBounds('a.ts', cast)).toHaveLength(0);
    expect(findUncastGenerateSeriesBounds('a.ts', wrongCast)).toHaveLength(1);
    expect(findUncastGenerateSeriesBounds('a.ts', outside)).toHaveLength(0);
  });

  // Source scan reads and parses every file across six packages and apps; CI took 8.1 s under coverage.
  it('every generate_series bound in the scanned source is cast', () => {
    const problems: string[] = [];
    let scanned = 0;
    for (const root of SCAN_ROOTS) {
      for (const file of sourceFiles(join(REPO_ROOT, root))) {
        scanned += 1;
        problems.push(...findUncastGenerateSeriesBounds(file, readFileSync(file, 'utf8')));
      }
    }
    expect(scanned).toBeGreaterThan(100);
    expect(problems).toEqual([]);
  }, 60_000);
});
