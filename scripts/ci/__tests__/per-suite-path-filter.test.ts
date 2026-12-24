import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  classifySuiteFlags,
  formatCiOutputs,
  isSafeRepoPath,
  isValidatePath,
  parseChangedFileLine,
  parseCiChangedFiles,
} from '../expensive-suite.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const classifier = path.join(repoRoot, 'scripts/ci/expensive-suite.mjs');

const ALL_TRUE = {
  run_unit: true,
  run_build: true,
  run_integration: true,
  run_migrations: true,
  run_boot: true,
  run_e2e: true,
};
const ALL_FALSE = {
  run_unit: false,
  run_build: false,
  run_integration: false,
  run_migrations: false,
  run_boot: false,
  run_e2e: false,
};
const VALIDATE_ONLY = {
  run_unit: true,
  run_build: true,
  run_integration: false,
  run_migrations: false,
  run_boot: false,
  run_e2e: false,
};

const ALL_TRUE_OUTPUT =
  'full_suite=true\nrun_unit=true\nrun_build=true\nrun_integration=true\nrun_migrations=true\nrun_boot=true\nrun_e2e=true\n';
const ALL_FALSE_OUTPUT =
  'full_suite=false\nrun_unit=false\nrun_build=false\nrun_integration=false\nrun_migrations=false\nrun_boot=false\nrun_e2e=false\n';
const VALIDATE_OUTPUT =
  'full_suite=true\nrun_unit=true\nrun_build=true\nrun_integration=false\nrun_migrations=false\nrun_boot=false\nrun_e2e=false\n';

function runClassifier(
  stdin: string,
  args: string[] = [],
): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [classifier, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    input: stdin,
  });
  return { status: result.status, stdout: result.stdout };
}

// PR #3241 exact changed files.
const PR_3241 = [
  'scripts/validate/sec-audit-label-decision.cjs',
  'scripts/validate/__tests__/sec-audit-label-decision.test.ts',
];

describe('docs / copy behavior is preserved', () => {
  it('turns every suite off for docs-only and marketing-copy-only diffs', () => {
    expect(classifySuiteFlags(['docs/ROADMAP.md', 'README.md'])).toEqual(ALL_FALSE);
    expect(classifySuiteFlags(['apps/marketing/app/content/pricing.ts'])).toEqual(ALL_FALSE);
    expect(formatCiOutputs(['docs/ROADMAP.md', 'README.md'])).toBe(ALL_FALSE_OUTPUT);
    expect(runClassifier('docs/ROADMAP.md\nREADME.md\n').stdout).toBe(ALL_FALSE_OUTPUT);
    expect(runClassifier('modified\tdocs/ROADMAP.md\t\nadded\tCHANGELOG.md\t\n').stdout).toBe(
      ALL_FALSE_OUTPUT,
    );
  });

  it('keeps full_suite and every suite on for product code', () => {
    for (const file of [
      'apps/admin/src/app/page.tsx',
      'apps/server/src/index.ts',
      'packages/db/src/schema/users.ts',
      'pnpm-lock.yaml',
      '.github/workflows/ci.yml',
      'apps/server/Dockerfile.forge',
      'e2e/smoke.e2e.ts',
      'apps/marketing/app/content/__tests__/nav.test.ts',
    ]) {
      expect(classifySuiteFlags([file])).toEqual(ALL_TRUE);
      expect(formatCiOutputs([file])).toBe(ALL_TRUE_OUTPUT);
    }
  });

  it('keeps every suite on when copy is mixed with product code', () => {
    expect(classifySuiteFlags(['docs/ROADMAP.md', 'apps/admin/src/app/page.tsx'])).toEqual(
      ALL_TRUE,
    );
  });
});

describe('scripts/validate only', () => {
  it('keeps unit and build on and turns integration, migrations, boot, and E2E off', () => {
    expect(classifySuiteFlags(PR_3241)).toEqual(VALIDATE_ONLY);
    expect(formatCiOutputs(PR_3241)).toBe(VALIDATE_OUTPUT);
    expect(runClassifier(`${PR_3241.join('\n')}\n`).stdout).toBe(VALIDATE_OUTPUT);
    expect(
      runClassifier(
        'modified\tscripts/validate/sec-audit-label-decision.cjs\t\nadded\tscripts/validate/__tests__/sec-audit-label-decision.test.ts\t\n',
      ).stdout,
    ).toBe(VALIDATE_OUTPUT);
    expect(
      classifySuiteFlags(
        ['removed\tscripts/validate/old-check.ts'].map((l) => parseChangedFileLine(l)),
      ),
    ).toEqual(VALIDATE_ONLY);
  });

  it('recognizes scripts/validate paths and not the directory itself', () => {
    expect(isValidatePath('scripts/validate/structure.ts')).toBe(true);
    expect(isValidatePath('scripts/validate')).toBe(false);
    expect(isValidatePath('scripts/validation/x.ts')).toBe(false);
    expect(isValidatePath('scripts/validate/README.md')).toBe(false);
  });

  it('treats markdown under scripts/validate as docs / copy', () => {
    expect(classifySuiteFlags(['scripts/validate/README.md'])).toEqual(ALL_FALSE);
  });

  it('takes the union for docs / copy mixed with scripts/validate', () => {
    expect(classifySuiteFlags(['docs/ROADMAP.md', ...PR_3241])).toEqual(VALIDATE_ONLY);
    expect(formatCiOutputs(['README.md', 'scripts/validate/structure.ts'])).toBe(VALIDATE_OUTPUT);
  });
});

describe('always-full paths fail closed to every suite on', () => {
  const alwaysFull = [
    'package.json',
    'apps/admin/package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'turbo.json',
    'biome.json',
    'tsconfig.json',
    'tsconfig.base.json',
    'packages/db/tsconfig.json',
    'vitest.config.ts',
    'playwright.config.ts',
    'playwright.smoke.config.ts',
    '.npmrc',
    '.nvmrc',
    '.pnpmfile.cjs',
    '.github/workflows/ci.yml',
    '.github/actions/setup-pnpm-node/action.yml',
    'packages/core/src/index.ts',
    'e2e/smoke.e2e.ts',
    'scripts/ci/expensive-suite.mjs',
    'scripts/ci/__tests__/expensive-suite.test.ts',
    'scripts/gates/ci-gate.ts',
    'apps/server/Dockerfile',
    'apps/server/Dockerfile.forge',
    '.devcontainer/Dockerfile',
    'docker-compose.yml',
    'docker-compose.forge.yml',
    'deployment/fly.toml',
    'infrastructure/docker-compose/services/test.yml',
    'packages/db/migrations/0001_init.sql',
    'packages/db/src/schema/users.ts',
    'apps/admin/src/app/page.tsx',
    'scripts/validate-other/x.ts',
    'unknown/path.txt',
  ];

  it.each(alwaysFull)('%s runs every suite, alone and mixed with scripts/validate', (file) => {
    expect(classifySuiteFlags([file])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([...PR_3241, file])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags(['README.md', ...PR_3241, file])).toEqual(ALL_TRUE);
  });

  it('runs every suite when scripts/validate is mixed with .github, packages, package.json, or scripts/ci', () => {
    expect(classifySuiteFlags([...PR_3241, '.github/workflows/ci.yml'])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([...PR_3241, 'packages/db/src/index.ts'])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([...PR_3241, 'package.json'])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([...PR_3241, 'scripts/ci/expensive-suite.mjs'])).toEqual(ALL_TRUE);
  });
});

describe('unsafe, renamed, empty, and malformed input fails closed', () => {
  it.each([
    'scripts/validate/../ci/expensive-suite.mjs',
    'scripts/validate/..',
    'scripts/validate/./x.ts',
    'scripts/validate//x.ts',
    '/scripts/validate/x.ts',
    'scripts/validate/x.ts/',
    'scripts\\validate\\x.ts',
    'scripts/validate/%2e%2e/ci/x.mjs',
    ' scripts/validate/x.ts',
    'scripts/validate/x.ts ',
    'docs/../package.json',
  ])('%s is unsafe and runs every suite', (file) => {
    expect(isSafeRepoPath(file)).toBe(false);
    expect(classifySuiteFlags([file])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([...PR_3241, file])).toEqual(ALL_TRUE);
  });

  it('runs every suite on an empty, missing, or non-array list', () => {
    expect(classifySuiteFlags([])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags(undefined)).toEqual(ALL_TRUE);
    expect(classifySuiteFlags(null)).toEqual(ALL_TRUE);
    expect(classifySuiteFlags('scripts/validate/x.ts')).toEqual(ALL_TRUE);
    expect(classifySuiteFlags({ 0: 'scripts/validate/x.ts' })).toEqual(ALL_TRUE);
    expect(runClassifier('').stdout).toBe(ALL_TRUE_OUTPUT);
  });

  it('runs every suite on malformed entries', () => {
    expect(classifySuiteFlags([null])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([42])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([{ status: 'modified' }])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([{ path: 'scripts/validate/x.ts' }])).toEqual(ALL_TRUE);
    expect(parseChangedFileLine('a\tb\tc\td')).toBeNull();
    expect(parseCiChangedFiles('scripts/validate/x.ts\n\nscripts/validate/y.ts\n')).toBeNull();
    expect(runClassifier('scripts/validate/x.ts\n\nscripts/validate/y.ts\n').stdout).toBe(
      ALL_TRUE_OUTPUT,
    );
    expect(runClassifier('modified\tscripts/validate/x.ts\t\textra\n').stdout).toBe(
      ALL_TRUE_OUTPUT,
    );
  });

  it('runs every suite for renames, copies, and unknown statuses', () => {
    expect(
      classifySuiteFlags([parseChangedFileLine('renamed\tscripts/validate/x.ts\tpackages/a.ts')]),
    ).toEqual(ALL_TRUE);
    expect(classifySuiteFlags([parseChangedFileLine('renamed\tdocs/a.md\tdocs/b.md')])).toEqual(
      ALL_TRUE,
    );
    expect(classifySuiteFlags([parseChangedFileLine('copied\tscripts/validate/x.ts\t')])).toEqual(
      ALL_TRUE,
    );
    expect(classifySuiteFlags([parseChangedFileLine('surprise\tscripts/validate/x.ts\t')])).toEqual(
      ALL_TRUE,
    );
    expect(classifySuiteFlags([parseChangedFileLine('\tscripts/validate/x.ts\t')])).toEqual(
      ALL_TRUE,
    );
    // A previous filename on a non-rename status is still treated as a rename.
    expect(
      classifySuiteFlags([
        parseChangedFileLine('modified\tscripts/validate/x.ts\tscripts/ci/y.mjs'),
      ]),
    ).toEqual(ALL_TRUE);
    expect(runClassifier('renamed\tscripts/validate/x.ts\tscripts/validate/y.ts\n').stdout).toBe(
      ALL_TRUE_OUTPUT,
    );
  });

  it('leaves the design-system mode output unchanged', () => {
    const ds = runClassifier('packages/tokens/src/tokens.css\n', ['--ds']).stdout;
    expect(ds).toContain('showcase=true');
    expect(ds).not.toContain('run_unit=');
  });
});

describe('ci.yml per-suite wiring', () => {
  const ci = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const job = (id: string): string => {
    const start = ci.indexOf(`\n  ${id}:\n`);
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
    return next < 0 ? rest : rest.slice(0, next + 1);
  };

  it('declares every per-suite output on the changes job', () => {
    const changes = job('changes');
    for (const flag of [
      'run_unit',
      'run_build',
      'run_integration',
      'run_migrations',
      'run_boot',
      'run_e2e',
    ]) {
      expect(changes).toContain(
        [`      ${flag}: `, '$', `{{ steps.detect.outputs.${flag} }}`].join(''),
      );
      expect(changes).toContain([`echo "${flag}=`, '$', `{${flag}}"`].join(''));
    }
    expect(changes).toContain('node trusted-classifier/scripts/ci/expensive-suite.mjs');
  });

  it('gates each suite job on its own flag', () => {
    expect(job('test-unit')).toContain("needs.changes.outputs.run_unit == 'true'");
    expect(job('build')).toContain("needs.changes.outputs.run_build == 'true'");
    expect(job('db-migrations')).toContain("needs.changes.outputs.run_migrations == 'true'");
    expect(job('server-tsx-boot')).toContain("needs.changes.outputs.run_boot == 'true'");
    expect(job('test-integration')).toContain("needs.changes.outputs.run_integration == 'true'");
    expect(job('test-integration-extended')).toContain(
      "needs.changes.outputs.run_integration == 'true'",
    );
    expect(job('coverage')).toContain("needs.changes.outputs.run_unit == 'true'");
    for (const id of ['e2e-prepare', 'e2e-smoke', 'e2e-accessibility', 'e2e-visual']) {
      expect(job(id)).toContain("needs.changes.outputs.run_e2e == 'true'");
    }
  });

  it('keeps Quality and Typecheck off every suite flag', () => {
    for (const id of ['quality', 'typecheck']) {
      expect(job(id)).not.toContain('needs.changes.outputs.run_');
      expect(job(id)).not.toContain('needs.changes.outputs.full_suite');
    }
  });

  it('passes each required result job its own suite flag and keeps the required names', () => {
    const expected: Record<string, [string, string]> = {
      'test-unit-result': ['Unit Tests', 'run_unit'],
      'build-result': ['Build', 'run_build'],
      'db-migrations-result': ['Drizzle Migrations', 'run_migrations'],
      'test-integration-result': ['Integration Tests', 'run_integration'],
      'e2e-smoke-result': ['E2E Smoke', 'run_e2e'],
      'e2e-accessibility-result': ['Accessibility (E2E)', 'run_e2e'],
      'e2e-visual-result': ['Visual Regression (E2E)', 'run_e2e'],
      'coverage-result': ['Coverage', 'run_unit'],
    };
    for (const [id, [name, flag]] of Object.entries(expected)) {
      const block = job(id);
      expect(block).toContain(`    name: ${name}\n`);
      expect(block).toContain(
        [`SUITE_FLAG: `, '$', `{{ needs.changes.outputs.${flag} }}`].join(''),
      );
    }
  });
});
