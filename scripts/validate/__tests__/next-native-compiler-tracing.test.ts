import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyTracedFiles } from 'next/dist/build/utils.js';
import { defaultConfig } from 'next/dist/server/config-shared.js';
import * as ts from 'typescript/ast';
import { API } from 'typescript/sync';
import { afterEach, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const glob: (
  pattern: string,
  options: { cwd: string; nodir: boolean; dot: boolean },
  callback: (error: Error | null, files: string[]) => void,
) => void = require('next/dist/compiled/glob');
const roots: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'revealui-next-native-trace-'));
  roots.push(root);
  return root;
}

function globFiles(cwd: string, pattern: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    glob(pattern, { cwd, nodir: true, dot: true }, (error, files) => {
      if (error) reject(error);
      else resolve(files.map((file) => join(cwd, file)));
    });
  });
}

function configuredPatterns(): string[] {
  const file = fileURLToPath(new URL('../../../apps/admin/next.config.mjs', import.meta.url));
  using api = new API();
  using lease = api.createSourceFile(file, readFileSync(file, 'utf8'));
  const patterns: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'outputFileTracingIncludes' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const route of node.initializer.properties) {
        if (
          ts.isPropertyAssignment(route) &&
          ts.isStringLiteralLikeNode(route.name) &&
          route.name.text === '/*' &&
          ts.isArrayLiteralExpression(route.initializer)
        ) {
          for (const value of route.initializer.elements) {
            if (ts.isStringLiteralLikeNode(value)) patterns.push(value.text);
          }
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(lease.sourceFile);
  expect(patterns.length).toBeGreaterThan(0);
  return patterns;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('keeps the native compiler dependency resolvable in relocated Next standalone output', async () => {
  const root = temporaryRoot();
  const app = join(root, 'apps/admin');
  const dist = join(app, '.next');
  const platformName = `@typescript/typescript-${process.platform}-${process.arch}`;
  const installedCompiler = require.resolve('typescript/package.json');
  const installedPlatform = createRequire(installedCompiler).resolve(
    `${platformName}/package.json`,
  );
  const compiler = join(
    root,
    'node_modules/.pnpm/typescript@future-version/node_modules/typescript',
  );
  const platform = join(root, 'node_modules/.pnpm/native-platform/node_modules', platformName);
  const lookup = join(dirname(compiler), platformName);
  mkdirSync(dist, { recursive: true });
  mkdirSync(dirname(compiler), { recursive: true });
  mkdirSync(dirname(platform), { recursive: true });
  mkdirSync(dirname(lookup), { recursive: true });
  // Synthetic input uses real published package bytes; Next performs every output copy.
  symlinkSync(dirname(installedCompiler), compiler, 'dir');
  symlinkSync(dirname(installedPlatform), platform, 'dir');
  symlinkSync(relative(dirname(lookup), platform), lookup, 'dir');
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  const baseFiles = [
    ...(await globFiles(root, `${relative(root, compiler)}/**/*`)),
    ...(await globFiles(root, `${relative(root, platform)}/**/*`)),
  ];
  const patterns = configuredPatterns();

  async function probe(includeLookup: boolean) {
    const included = includeLookup
      ? (await Promise.all(patterns.map((pattern) => globFiles(app, pattern)))).flat()
      : [];
    const files = [...new Set([...baseFiles, ...included])].map((file) => relative(dist, file));
    writeFileSync(join(dist, 'next-server.js.nft.json'), JSON.stringify({ version: 1, files }));
    await copyTracedFiles(
      app,
      dist,
      [],
      undefined,
      root,
      { ...defaultConfig, output: 'standalone' },
      { version: 3, middleware: {}, functions: {}, sortedMiddleware: [] },
      false,
      false,
      new Set(),
    );
    const relocated = join(temporaryRoot(), 'standalone');
    renameSync(join(dist, 'standalone'), relocated);
    const entry = join(relocated, relative(root, compiler), 'dist/api/sync/api.js');
    return spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import { realpathSync } from 'node:fs';
      import { sep } from 'node:path';
      import { pathToFileURL } from 'node:url';
      const [entry, root, platformName] = process.argv.slice(1);
      const apiPath = realpathSync(entry);
      assert(apiPath.startsWith(root + sep));
      const { API } = await import(pathToFileURL(apiPath).href);
      const api = new API();
      try {
        const manifest = realpathSync(createRequire(apiPath).resolve(platformName + '/package.json'));
        assert(manifest.startsWith(root + sep));
        const lease = api.createSourceFile('standalone.ts', 'export const answer = 42;');
        try { assert.equal(lease.sourceFile.statements.length, 1); }
        finally { lease[Symbol.dispose](); }
      } finally { api[Symbol.dispose](); }
      console.log('native standalone parser passed');
    `,
        entry,
        relocated,
        platformName,
      ],
      { encoding: 'utf8' },
    );
  }

  const missingLookup = await probe(false);
  expect(missingLookup.status).not.toBe(0);
  expect(missingLookup.stderr).toContain(`Unable to resolve ${platformName}`);
  const complete = await probe(true);
  expect(complete.stderr).toBe('');
  expect(complete.status).toBe(0);
  expect(complete.stdout).toContain('native standalone parser passed');
});
