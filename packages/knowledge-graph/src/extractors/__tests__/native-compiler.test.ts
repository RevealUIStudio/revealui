import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { API, RetainedSourceFile } from 'typescript/sync';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAIMS_EVIDENCE_REL, claimsExtractor } from '../claims.js';
import { tsProjectExtractor } from '../ts-project.js';

// Vitest classifies function-valued getters as methods; retain the runtime getter shape.
const compilerPrototype: { readonly createSourceFile: unknown } = API.prototype;

const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'revealui-native-graph-'));
  roots.push(root);
  for (const [file, text] of Object.entries({
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/demo/package.json': '{"name":"demo"}',
    'packages/demo/src/a.ts': 'export default function () {}',
    'packages/demo/src/b.ts': 'export const value = 1; const hidden = 2;',
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return { repoRoot: root, repo: 'revealui', siteId: 'test', now: new Date(0) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('native compiler scans', () => {
  it('retains export semantics and closes one client after all source leases', async () => {
    const events: string[] = [];
    const close = API.prototype[Symbol.dispose];
    const release = RetainedSourceFile.prototype[Symbol.dispose];
    vi.spyOn(API.prototype, Symbol.dispose).mockImplementation(function (this: API) {
      events.push('api');
      close.call(this);
    });
    vi.spyOn(RetainedSourceFile.prototype, Symbol.dispose).mockImplementation(function (
      this: RetainedSourceFile,
    ) {
      events.push('lease');
      release.call(this);
    });
    const products = await tsProjectExtractor.extract(fixture());
    const symbols = products.flatMap((p) => p.nodes).filter((n) => n.kind === 'symbol');
    expect(symbols.map((n) => n.name).sort()).toEqual(['default', 'value']);
    expect(events).toEqual(['lease', 'lease', 'api']);
  });

  it('rejects a native failure instead of returning a partial graph', async () => {
    const getter = Object.getOwnPropertyDescriptor(API.prototype, 'createSourceFile')?.get;
    let calls = 0;
    vi.spyOn(compilerPrototype, 'createSourceFile', 'get').mockImplementation(function (this: API) {
      if (!getter) throw new Error('missing compiler API');
      const create: API['createSourceFile'] = getter.call(this);
      // Keep interception on this client after the official getter caches its method.
      const intercepted = new Proxy(create, {
        apply(target, receiver, args) {
          if (++calls === 2) throw new Error('native parse failed');
          return Reflect.apply(target, receiver, args);
        },
      });
      Object.defineProperty(this, 'createSourceFile', { value: intercepted, configurable: true });
      return intercepted;
    });
    const close = vi.spyOn(API.prototype, Symbol.dispose);
    const release = vi.spyOn(RetainedSourceFile.prototype, Symbol.dispose);
    await expect(tsProjectExtractor.extract(fixture())).rejects.toThrow('native parse failed');
    expect(calls).toBe(2);
    expect(release).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('rejects native claims parsing failure instead of returning an empty scan', async () => {
    const ctx = fixture();
    const claimsPath = join(ctx.repoRoot, CLAIMS_EVIDENCE_REL);
    mkdirSync(dirname(claimsPath), { recursive: true });
    writeFileSync(claimsPath, 'export const claimsEvidence = [];');
    vi.spyOn(compilerPrototype, 'createSourceFile', 'get').mockImplementation(() => {
      throw new Error('native claims parse failed');
    });
    const close = vi.spyOn(API.prototype, Symbol.dispose);

    await expect(claimsExtractor.extract(ctx)).rejects.toThrow('native claims parse failed');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('rejects claims client disposal failure after releasing its source', async () => {
    const ctx = fixture();
    const claimsPath = join(ctx.repoRoot, CLAIMS_EVIDENCE_REL);
    mkdirSync(dirname(claimsPath), { recursive: true });
    writeFileSync(claimsPath, 'export const claimsEvidence = [];');
    const close = API.prototype[Symbol.dispose];
    vi.spyOn(API.prototype, Symbol.dispose).mockImplementation(function (this: API) {
      close.call(this);
      throw new Error('native claims disposal failed');
    });
    const release = vi.spyOn(RetainedSourceFile.prototype, Symbol.dispose);

    await expect(claimsExtractor.extract(ctx)).rejects.toThrow('native claims disposal failed');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
