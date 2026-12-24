import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { classifySuiteFlags, formatCiOutputs } from '../expensive-suite.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// scripts/ci/expensive-suite.mjs at the base commit 1156c3ed, gzip + base64
// (the original file contains non-ASCII dashes). sha256 of the decoded bytes:
// 639422bbf5220a82cfddeede2bcd56e4d7372c13d0d398d0db769be9483541a8
const BASE_1156C3ED_CLASSIFIER_GZ_B64 = [
  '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',
].join('');

type Json = Record<string, unknown>;
type Outputs = Record<string, string>;

interface RunResult {
  status: number | null;
  outputs: Outputs;
  stdout: string;
  stderr: string;
}

// Stub gh: applies the caller's --jq filter to the fixture for that endpoint.
const GH_STUB = [
  '#!/usr/bin/env bash',
  'args="$*"',
  'filter="."',
  'prev=""',
  'for a in "$@"; do',
  '  if [ "$prev" = "--jq" ]; then filter="$a"; fi',
  '  prev="$a"',
  'done',
  'if [[ "$args" == *"/commits/"*"/pulls"* ]]; then',
  '  echo 0',
  'elif [[ "$args" == *"/pulls/"*"/files"* ]]; then',
  '  jq -r "$filter" < "$FIX/pr-files.json"',
  'elif [[ "$args" == *"/pulls/"* ]]; then',
  '  jq -r "$filter" < "$FIX/pr.json"',
  'elif [[ "$args" == *"/compare/"* ]]; then',
  '  jq -r "$filter" < "$FIX/compare.json"',
  'else',
  '  echo "stub gh: unexpected $args" >&2',
  '  exit 1',
  'fi',
  '',
].join('\n');

function baseClassifier(): Buffer {
  const bytes = gunzipSync(Buffer.from(BASE_1156C3ED_CLASSIFIER_GZ_B64, 'base64'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  expect(digest).toBe('639422bbf5220a82cfddeede2bcd56e4d7372c13d0d398d0db769be9483541a8');
  return bytes;
}

function newClassifier(): Buffer {
  return readFileSync(path.join(repoRoot, 'scripts/ci/expensive-suite.mjs'));
}

/** Returns the shell body of the ci.yml "Classify diff" step. */
function extractClassifyScript(): string {
  const lines = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8').split('\n');
  const step = lines.findIndex((line) => line.trim() === '- name: Classify diff');
  expect(step).toBeGreaterThan(0);
  let run = -1;
  for (let i = step; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() === 'run: |') {
      run = i;
      break;
    }
  }
  expect(run).toBeGreaterThan(step);
  const body: string[] = [];
  for (let i = run + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (!line.startsWith(' '.repeat(10))) break;
    body.push(line.slice(10));
  }
  return [body.join('\n'), ''].join('\n');
}

function commandWorks(cmd: string, args: string[]): boolean {
  return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
}

const HAVE_BASH_AND_JQ =
  commandWorks('bash', ['-c', 'exit 0']) && commandWorks('jq', ['--version']);

interface CaseOptions {
  classifier: Buffer;
  env: Record<string, string>;
  fixtures: Record<string, unknown>;
  promotionProof?: string;
}

function runClassifyStep(options: CaseOptions): RunResult {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-classify-step-'));
  try {
    const trusted = path.join(dir, 'trusted-classifier', 'scripts', 'ci');
    mkdirSync(trusted, { recursive: true });
    writeFileSync(path.join(trusted, 'expensive-suite.mjs'), options.classifier);
    if (options.promotionProof !== undefined) {
      writeFileSync(path.join(trusted, 'promotion-proof.mjs'), options.promotionProof);
    }
    const fix = path.join(dir, 'fix');
    mkdirSync(fix);
    for (const [name, value] of Object.entries(options.fixtures)) {
      writeFileSync(path.join(fix, name), JSON.stringify(value));
    }
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'gh'), GH_STUB);
    chmodSync(path.join(bin, 'gh'), 0o755);
    const script = path.join(dir, 'detect.sh');
    writeFileSync(script, extractClassifyScript());
    const outputFile = path.join(dir, 'github_output');
    writeFileSync(outputFile, '');
    const result = spawnSync('bash', [script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...options.env,
        FIX: fix,
        GITHUB_OUTPUT: outputFile,
        PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
      },
    });
    const outputs: Outputs = {};
    for (const line of readFileSync(outputFile, 'utf8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return { status: result.status, outputs, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function prEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    EVENT_NAME: 'pull_request',
    BASE_REF: 'test',
    HEAD_REF: 'feat/example',
    HEAD_REPO: 'RevealUIStudio/revealui',
    REF: 'refs/pull/1/merge',
    SHA: 'a'.repeat(40),
    BEFORE_SHA: '',
    PR_NUMBER: '1',
    REPO: 'RevealUIStudio/revealui',
    REPO_ID: '1',
    HEAD_SHA: 'b'.repeat(40),
    HEAD_REPO_ID: '1',
    ...extra,
  };
}

function pushEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    EVENT_NAME: 'push',
    BASE_REF: '',
    HEAD_REF: '',
    HEAD_REPO: '',
    REF: 'refs/heads/test',
    SHA: 'a'.repeat(40),
    BEFORE_SHA: 'c'.repeat(40),
    PR_NUMBER: '',
    REPO: 'RevealUIStudio/revealui',
    REPO_ID: '1',
    HEAD_SHA: '',
    HEAD_REPO_ID: '',
    ...extra,
  };
}

const SUITE_KEYS = [
  'full_suite',
  'run_unit',
  'run_build',
  'run_integration',
  'run_migrations',
  'run_boot',
  'run_e2e',
] as const;

function suiteFlags(outputs: Outputs): string[] {
  return SUITE_KEYS.map((key) => outputs[key] ?? 'missing');
}

const ALL_ON = SUITE_KEYS.map(() => 'true');
const ALL_OFF = SUITE_KEYS.map(() => 'false');
const VALIDATE_ONLY_FLAGS = ['true', 'true', 'true', 'false', 'false', 'false', 'false'];

const docs = (count: number): Json[] =>
  Array.from({ length: count }, (_, i) => ({
    status: 'modified',
    filename: 'docs/f'.concat(String(i), '.md'),
  }));
const validate = (count: number): Json[] =>
  Array.from({ length: count }, (_, i) => ({
    status: 'modified',
    filename: 'scripts/validate/f'.concat(String(i), '.ts'),
  }));

function prFixtures(files: Json[], changedFiles: unknown = files.length): Record<string, unknown> {
  return { 'pr-files.json': files, 'pr.json': { changed_files: changedFiles } };
}

const CLASSIFIERS: [string, () => Buffer][] = [
  ['base 1156c3ed (old) classifier', baseClassifier],
  ['new classifier', newClassifier],
];

describe('ci.yml Classify diff step', () => {
  it('extracts the Classify diff script from ci.yml', () => {
    const script = extractClassifyScript();
    expect(script.startsWith('set -euo pipefail')).toBe(true);
    expect(script).toContain('node trusted-classifier/scripts/ci/expensive-suite.mjs');
  });

  it('has bash and jq available to run the step', () => {
    expect(HAVE_BASH_AND_JQ).toBe(true);
  });
});

describe.skipIf(!HAVE_BASH_AND_JQ)(
  'transition: base 1156c3ed classifier with the new ci.yml',
  () => {
    it('runs every suite for renamed docs/a.md -> apps/server/src/index.ts', () => {
      const result = runClassifyStep({
        classifier: baseClassifier(),
        env: prEnv(),
        fixtures: prFixtures([
          {
            status: 'renamed',
            filename: 'apps/server/src/index.ts',
            previous_filename: 'docs/a.md',
          },
        ]),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.full_suite).toBe('true');
      expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    });

    const renameCases: [string, Json[]][] = [
      [
        'renamed docs/old.mdx -> packages/db/migrations/0001.sql',
        [
          {
            status: 'renamed',
            filename: 'packages/db/migrations/0001.sql',
            previous_filename: 'docs/old.mdx',
          },
        ],
      ],
      [
        'copied README.md -> apps/admin/src/evil.ts',
        [{ status: 'copied', filename: 'apps/admin/src/evil.ts', previous_filename: 'README.md' }],
      ],
      [
        'renamed docs -> code plus modified docs',
        [
          {
            status: 'renamed',
            filename: 'apps/server/src/index.ts',
            previous_filename: 'docs/a.md',
          },
          { status: 'modified', filename: 'README.md' },
        ],
      ],
      [
        'renamed code -> docs',
        [
          {
            status: 'renamed',
            filename: 'docs/a.md',
            previous_filename: 'apps/server/src/index.ts',
          },
        ],
      ],
      [
        'renamed docs -> docs',
        [{ status: 'renamed', filename: 'docs/b.md', previous_filename: 'docs/a.md' }],
      ],
      [
        'renamed scripts/validate -> scripts/validate',
        [
          {
            status: 'renamed',
            filename: 'scripts/validate/b.ts',
            previous_filename: 'scripts/validate/a.ts',
          },
        ],
      ],
      ['unknown status on a docs file', [{ status: 'surprise', filename: 'docs/a.md' }]],
      [
        'modified with a previous filename',
        [{ status: 'modified', filename: 'docs/a.md', previous_filename: 'apps/x.ts' }],
      ],
    ];

    it.each(
      renameCases,
    )('runs every suite for %s with the old and the new classifier', (_name, files) => {
      for (const [, classifier] of CLASSIFIERS) {
        const result = runClassifyStep({
          classifier: classifier(),
          env: prEnv(),
          fixtures: prFixtures(files),
        });
        expect(result.status, result.stderr).toBe(0);
        expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
      }
    });

    it('keeps plain docs-only diffs cheap with the old classifier', () => {
      const result = runClassifyStep({
        classifier: baseClassifier(),
        env: prEnv(),
        fixtures: prFixtures([
          { status: 'modified', filename: 'docs/a.md' },
          { status: 'added', filename: 'docs/b.mdx' },
          { status: 'removed', filename: 'README.md' },
        ]),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(suiteFlags(result.outputs)).toEqual(ALL_OFF);
      expect(result.outputs.reason).toBe('docs-copy-only');
    });

    it('keeps scripts/validate-only diffs on the full suite with the old classifier', () => {
      const result = runClassifyStep({
        classifier: baseClassifier(),
        env: prEnv(),
        fixtures: prFixtures(validate(2)),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    });

    it('lowers only integration, migrations, boot, and E2E for scripts/validate-only with the new classifier', () => {
      const result = runClassifyStep({
        classifier: newClassifier(),
        env: prEnv(),
        fixtures: prFixtures(validate(2)),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(suiteFlags(result.outputs)).toEqual(VALIDATE_ONLY_FLAGS);
      expect(result.outputs.reason).toBe('scripts-validate-only');
    });
  },
);

describe.skipIf(!HAVE_BASH_AND_JQ)(
  'transition: old classifier sees every path when a docs/ path is listed first',
  () => {
    const modified = (names: string[]): Json[] =>
      names.map((filename) => ({ status: 'modified', filename }));
    const leadingDocsCases: [string, string[]][] = [
      ['docs/a.md then apps/server/src/index.ts', ['docs/a.md', 'apps/server/src/index.ts']],
      ['docs/a.md then package.json', ['docs/a.md', 'package.json']],
      ['docs/a.md then .github/workflows/ci.yml', ['docs/a.md', '.github/workflows/ci.yml']],
      [
        'apps/docs/public/docs-pro/a.json then apps/server/src/index.ts',
        ['apps/docs/public/docs-pro/a.json', 'apps/server/src/index.ts'],
      ],
      ['docs/a.md then scripts/validate/a.ts', ['docs/a.md', 'scripts/validate/a.ts']],
    ];

    it.each(
      leadingDocsCases,
    )('PR into test runs every suite for %s (old classifier)', (_n, names) => {
      const result = runClassifyStep({
        classifier: baseClassifier(),
        env: prEnv(),
        fixtures: prFixtures(modified(names)),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.full_suite).toBe('true');
      expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    });

    it.each(
      leadingDocsCases,
    )('PR into test with the new classifier for %s: full_suite on, integration lowered only for scripts/validate', (_n, names) => {
      const result = runClassifyStep({
        classifier: newClassifier(),
        env: prEnv(),
        fixtures: prFixtures(modified(names)),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.full_suite).toBe('true');
      const validateMix = names.every(
        (name) => name.startsWith('docs/') || name.startsWith('scripts/validate/'),
      );
      expect(suiteFlags(result.outputs)).toEqual(validateMix ? VALIDATE_ONLY_FLAGS : ALL_ON);
    });

    it('push to test runs every suite for docs/a.md then apps/server/src/index.ts (old classifier)', () => {
      const result = runClassifyStep({
        classifier: baseClassifier(),
        env: pushEnv({ REF: 'refs/heads/test' }),
        fixtures: {
          'compare.json': { files: modified(['docs/a.md', 'apps/server/src/index.ts']) },
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.outputs.full_suite).toBe('true');
      expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    });

    it('PR into test still skips every suite for a docs-only list starting with README.md (old classifier)', () => {
      const result = runClassifyStep({
        classifier: baseClassifier(),
        env: prEnv(),
        fixtures: prFixtures(modified(['README.md', 'docs/a.md', 'CHANGELOG.md'])),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(suiteFlags(result.outputs)).toEqual(ALL_OFF);
      expect(result.outputs.reason).toBe('docs-copy-only');
    });
  },
);

describe.skipIf(!HAVE_BASH_AND_JQ)('truncated changed-file lists fail closed', () => {
  it('runs every suite when the PR files list reaches the 3000-file cap', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: prEnv(),
      fixtures: prFixtures(docs(3000), 3000),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    expect(result.outputs.reason).toBe('file-list-truncated');
  });

  it('runs every suite when the PR changed_files count differs from the listed count', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: prEnv(),
      fixtures: prFixtures(docs(5), 9),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    expect(result.outputs.reason).toBe('file-list-truncated');
  });

  it('runs every suite when the PR changed_files count is missing', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: prEnv(),
      fixtures: { 'pr-files.json': docs(5), 'pr.json': {} },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
  });

  it('still skips every suite for a complete docs-only PR list', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: prEnv(),
      fixtures: prFixtures(docs(5), 5),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_OFF);
  });

  it('runs every suite when a push compare list reaches the 300-file cap', () => {
    for (const files of [validate(300), docs(300)]) {
      const result = runClassifyStep({
        classifier: newClassifier(),
        env: pushEnv(),
        fixtures: { 'compare.json': { files } },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
      expect(result.outputs.reason).toBe('file-list-truncated');
    }
  });

  it('still lowers suites for a push compare list under the cap', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: pushEnv(),
      fixtures: { 'compare.json': { files: validate(299) } },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(VALIDATE_ONLY_FLAGS);
  });
});

describe.skipIf(!HAVE_BASH_AND_JQ)('main always runs every suite', () => {
  it.each(CLASSIFIERS)('push to main runs every suite (%s)', (_name, classifier) => {
    for (const files of [docs(2), validate(2)]) {
      const result = runClassifyStep({
        classifier: classifier(),
        env: pushEnv({ REF: 'refs/heads/main' }),
        fixtures: { 'compare.json': { files } },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    }
  });

  it.each(CLASSIFIERS)('pull request into main runs every suite (%s)', (_name, classifier) => {
    const result = runClassifyStep({
      classifier: classifier(),
      env: prEnv({ BASE_REF: 'main', HEAD_REF: 'feature' }),
      fixtures: prFixtures(docs(2)),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
  });

  it('proven test to main promotion runs every suite', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: prEnv({ BASE_REF: 'main', HEAD_REF: 'test' }),
      fixtures: prFixtures(docs(2)),
      promotionProof: 'console.log("proven");\n',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_ON);
    expect(result.outputs.promotion_proven).toBe('true');
  });

  it('push to test still skips every suite for docs-only', () => {
    const result = runClassifyStep({
      classifier: newClassifier(),
      env: pushEnv({ REF: 'refs/heads/test' }),
      fixtures: { 'compare.json': { files: docs(2) } },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(suiteFlags(result.outputs)).toEqual(ALL_OFF);
  });
});

describe('classifySuiteFlags prototype safety', () => {
  const ALL_TRUE = {
    run_unit: true,
    run_build: true,
    run_integration: true,
    run_migrations: true,
    run_boot: true,
    run_e2e: true,
  };

  it('never reads status or path from Object.prototype', () => {
    const inherited = Object.create({ status: 'modified', path: 'scripts/validate/a.ts' });
    expect(classifySuiteFlags([inherited])).toEqual(ALL_TRUE);
    const out = formatCiOutputs([inherited]);
    expect(out).toContain('full_suite=true\n');
    expect(out).not.toContain('=false');
  });

  it('never reads inherited fields from a prototype object', () => {
    const proto: Record<string, unknown> = {};
    proto.status = 'modified';
    proto.path = 'docs/a.md';
    const inherited = Object.create(proto);
    expect(classifySuiteFlags([inherited])).toEqual(ALL_TRUE);
    expect(formatCiOutputs([inherited])).not.toContain('=false');
  });

  it('ignores an inherited previousPath and uses own fields only', () => {
    const entry = Object.assign(Object.create({ previousPath: 'apps/server/src/index.ts' }), {
      status: 'modified',
      path: 'scripts/validate/a.ts',
    });
    expect(classifySuiteFlags([entry])).toEqual({
      run_unit: true,
      run_build: true,
      run_integration: false,
      run_migrations: false,
      run_boot: false,
      run_e2e: false,
    });
  });

  it('fails closed for __proto__ and constructor paths', () => {
    expect(classifySuiteFlags(['__proto__'])).toEqual(ALL_TRUE);
    expect(classifySuiteFlags(['constructor'])).toEqual(ALL_TRUE);
  });
});
