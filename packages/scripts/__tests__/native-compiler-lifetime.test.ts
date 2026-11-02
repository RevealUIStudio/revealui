import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { API, RetainedSourceFile } from 'typescript/sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyzeFileAST, analyzeFiles } from '../analyzers/console-analyzer.js';
import { ScriptRegistry } from '../registry/script-registry.js';
import { ScriptScanner } from '../registry/script-scanner.js';

let root: string;
let events: string[];
// Vitest classifies function-valued getters as methods; retain the runtime getter shape.
const compilerPrototype: { readonly createSourceFile: unknown } = API.prototype;

const disposeApi = API.prototype[Symbol.dispose];
const disposeLease = RetainedSourceFile.prototype[Symbol.dispose];
const createSourceFile = Object.getOwnPropertyDescriptor(API.prototype, 'createSourceFile')?.get;

function source(name: string, text: string): string {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'revealui-native-compiler-'));
  events = [];
  vi.spyOn(API.prototype, Symbol.dispose).mockImplementation(function (this: API) {
    events.push('api');
    disposeApi.call(this);
  });
  vi.spyOn(RetainedSourceFile.prototype, Symbol.dispose).mockImplementation(function (
    this: RetainedSourceFile,
  ) {
    events.push('lease');
    disposeLease.call(this);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('native compiler ownership', () => {
  it('preserves TSX, parent guards and UTF-16 locations, then releases the file before its API', () => {
    const line = "const icon = '🙂'; console.log(<div>{icon}</div>);";
    const file = source(
      'apps/demo/src/view.tsx',
      `if (process.env.NODE_ENV !== 'production') { console.log('guarded'); }\n${line}\nconsole.error('allowed');`,
    );
    expect(analyzeFileAST(file, root)).toEqual([
      expect.objectContaining({
        file: 'apps/demo/src/view.tsx',
        line: 2,
        column: line.indexOf('console') + 1,
        method: 'log',
      }),
    ]);
    expect(events).toEqual(['lease', 'api']);
  });

  it('keeps a caller-owned API usable after returning plain findings', () => {
    using api = new API();
    const file = source('apps/demo/src/log.ts', "console.log('visible');");
    expect(analyzeFileAST(file, root, api)).toHaveLength(1);
    expect(events).toEqual(['lease']);
    using next = api.createSourceFile('next.ts', 'export const next = 1;');
    expect(next.sourceFile.statements).toHaveLength(1);
  });

  it('reuses one API per batch and releases every source across repeated real scans', async () => {
    const files = ['a', 'b', 'c'].map((name) =>
      source(`apps/demo/src/${name}.ts`, `console.log('${name}');`),
    );
    for (let i = 0; i < 5; i++) {
      await analyzeFiles(files, root, 'ast');
      expect(events.slice(i * 4)).toEqual(['lease', 'lease', 'lease', 'api']);
    }
  });

  it.each(['regex', 'auto'] as const)(
    'does not start an unused compiler for JavaScript in %s mode',
    async (mode) => {
      const file = source('apps/demo/src/log.js', "console.log('visible');");
      const result = await analyzeFiles([file], root, mode);
      expect(result.usages).toHaveLength(1);
      expect(events).toEqual([]);
    },
  );

  it('propagates compiler failures and still closes its API', () => {
    const file = source('apps/demo/src/log.ts', "console.log('visible');");
    vi.spyOn(compilerPrototype, 'createSourceFile', 'get').mockImplementation(() => {
      throw new Error('compiler unavailable');
    });
    expect(() => analyzeFileAST(file, root)).toThrow('compiler unavailable');
    expect(events).toEqual(['api']);
  });

  it('releases the source before the API when traversal throws', () => {
    const file = source('apps/demo/src/log.ts', "console.log('visible');");
    vi.spyOn(compilerPrototype, 'createSourceFile', 'get').mockImplementation(function (this: API) {
      if (!createSourceFile) throw new Error('missing compiler API');
      const create: API['createSourceFile'] = createSourceFile.call(this);
      return new Proxy(create, {
        apply(target, receiver, args) {
          const lease: RetainedSourceFile = Reflect.apply(target, receiver, args);
          vi.spyOn(lease.sourceFile, 'forEachChild').mockImplementation(() => {
            throw new Error('traversal failed');
          });
          return lease;
        },
      });
    });
    expect(() => analyzeFileAST(file, root)).toThrow('traversal failed');
    expect(events).toEqual(['lease', 'api']);
  });

  it('keeps the async scanner API alive across file reads', async () => {
    const file = source('scripts/check.ts', 'class Check extends BaseCLI { name = "check"; }');
    const scanner = new ScriptScanner({ projectRoot: root });
    const pending = scanner.scanScript(file);
    expect(events).toEqual([]);
    expect(await pending).toEqual(expect.objectContaining({ name: 'check' }));
    expect(events).toEqual(['lease', 'api']);
  });

  it('propagates unreadable script errors and closes the async scanner API', async () => {
    const scanner = new ScriptScanner({ projectRoot: root });
    await expect(scanner.scanScript(join(root, 'missing.ts'))).rejects.toThrow();
    expect(events).toEqual(['api']);
  });

  it('preserves the prior registry if a scan fails', async () => {
    source('scripts/check.ts', 'class Check extends BaseCLI { name = "check"; }');
    const registryFile = source('.revealui/script-registry.json', '{"prior":true}\n');
    vi.spyOn(ScriptScanner.prototype, 'scanScript').mockRejectedValue(new Error('read failed'));
    const registry = new ScriptRegistry({ projectRoot: root });
    await expect(registry.generate({ force: true })).rejects.toThrow(AggregateError);
    expect(readFileSync(registryFile, 'utf8')).toBe('{"prior":true}\n');
    expect(events).toEqual(['api']);
  });
});
