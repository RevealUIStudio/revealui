import { describe, expect, it } from 'vitest';
import {
  collectPackageSources,
  type PackageSource,
  validatePublicationDependencies,
  validateVersionPolicy,
} from '../version-policy.js';

const privateCompiler: PackageSource = {
  file: 'packages/compiler/package.json',
  manifest: { name: '@revealui/compiler', version: '0.1.0', private: true },
};
function consumer(manifest: Partial<PackageSource['manifest']>): PackageSource {
  return {
    file: 'packages/consumer/package.json',
    manifest: { name: '@revealui/consumer', version: '0.1.0', ...manifest },
  };
}

describe('published dependency closure', () => {
  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'] as const)(
    'rejects a private runtime target in %s',
    (kind) => {
      const result = validatePublicationDependencies([
        privateCompiler,
        consumer({ [kind]: { '@revealui/compiler': 'workspace:*' } }),
      ]);
      expect(result).toHaveLength(1);
      expect(result[0]?.rule).toBe('publishable-dependency-closure');
      expect(result[0]?.detail).toContain(`${kind}.@revealui/compiler`);
    },
  );

  it.each([
    'npm:@revealui/compiler@0.1.0',
    'npm:@revealui/compiler',
    'workspace:@revealui/compiler@*',
    'workspace:../compiler',
    'workspace:@revealui/missing@*',
    'file:../compiler',
    'link:../compiler',
  ])('rejects a private target hidden behind an import alias: %s', (specifier) => {
    expect(
      validatePublicationDependencies([
        privateCompiler,
        consumer({ dependencies: { 'compiler-api': specifier } }),
      ]),
    ).toHaveLength(1);
  });

  it('accepts an exact public compiler target without treating its import name as a workspace edge', () => {
    expect(
      validateVersionPolicy([
        privateCompiler,
        consumer({ dependencies: { '@revealui/compiler': 'npm:typescript@6.0.3' } }),
      ]),
    ).toEqual([]);
  });

  it.each(['npm:typescript@^6.0.3', 'npm:typescript@latest', 'npm:typescript'])(
    'does not exempt an unpinned npm alias from version policy: %s',
    (specifier) => {
      expect(
        validateVersionPolicy([
          consumer({ dependencies: { '@revealui/compiler': specifier } }),
        ]).map((failure) => failure.rule),
      ).toContain('exact-npm-alias');
    },
  );

  it('retains private tooling for development and private consumers only', () => {
    expect(
      validatePublicationDependencies([
        privateCompiler,
        consumer({ devDependencies: { '@revealui/compiler': 'workspace:*' } }),
        consumer({ private: true, dependencies: { '@revealui/compiler': 'workspace:*' } }),
      ]),
    ).toEqual([]);
  });

  it('preserves historical optional range policy while enforcing optional closure and alias pins', () => {
    expect(
      validateVersionPolicy([
        consumer({ optionalDependencies: { '@revealui/ai': 'workspace:*' } }),
        { file: 'packages/ai/package.json', manifest: { name: '@revealui/ai', version: '1.0.0' } },
      ]),
    ).toEqual([]);
    expect(
      validateVersionPolicy([
        consumer({ optionalDependencies: { '@revealui/compiler': 'npm:typescript@^6.0.3' } }),
      ]).map((failure) => failure.rule),
    ).toContain('exact-npm-alias');
  });

  it('checks every actual public package so a sibling offender cannot remain hidden', () => {
    expect(validatePublicationDependencies(collectPackageSources())).toEqual([]);
  });
});
