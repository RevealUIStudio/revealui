import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repository = resolve(import.meta.dirname, '../../..');
describe('trusted CI execution evidence production', () => {
  for (const workflow of ['ci.yml', 'security.yml']) {
    it(`${workflow} records every executing job before any pull request code, cache or setup runs`, () => {
      const source = readFileSync(resolve(repository, '.github/workflows', workflow), 'utf8');
      const jobs = source
        .slice(source.indexOf('\njobs:\n'))
        .split(/^ {2}[a-z][a-z0-9-]*:\s*$/m)
        .slice(1);
      expect(jobs.length).toBeGreaterThan(0);
      for (const job of jobs) {
        const steps = job.slice(job.indexOf('    steps:\n') + '    steps:\n'.length);
        expect(job).toContain('    steps:\n');
        const first =
          /^ {6}- uses: actions\/checkout@([a-f0-9]{40})[^\n]*\n((?: {8}[^\n]*\n|\n)*) {6}- name: Record executed review CI context\n {8}uses: \.\/\.github\/actions\/review-ci-context\n/.exec(
            steps,
          );
        expect(first, job.slice(0, 150)).not.toBeNull();
        expect(first?.[1]).toBe('9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0');
        expect(first?.[2]).toContain('persist-credentials: false');
        // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Actions expression
        expect(first?.[2]).toContain('ref: ${{ github.sha }}');
      }
    });
  }
  it('runs the producer with a clean environment and a fixed interpreter before PR Node setup', () => {
    const action = readFileSync(
      resolve(repository, '.github/actions/review-ci-context/action.yml'),
      'utf8',
    );
    expect(action).toContain('env -i PATH=/usr/bin:/bin');
    expect(action).toContain('/usr/bin/node');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Actions expression
    expect(action).toContain('REVEALFLEET_WORKFLOW_SHA: ${{ github.workflow_sha }}');
    expect(action).not.toMatch(/secrets\.|NODE_OPTIONS|GITHUB_TOKEN|npm |pnpm /);
  });
});

it('CodeQL analyzes source without executing PR lifecycle code before trusted SARIF capture', () => {
  const workflow = readFileSync(resolve(repository, '.github/workflows/security.yml'), 'utf8');
  const job = workflow.slice(
    workflow.indexOf('  codeql:\n'),
    workflow.indexOf('  # Dependency review'),
  );
  expect(job).toContain('build-mode: none');
  expect(job).not.toMatch(/pnpm |npm |action-setup|setup-node|autobuild/);
  expect(job).toContain('id: analyze');
  expect(job).toContain('wait-for-processing: true');
  expect(job).toContain('Record processed review CodeQL context');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal protected step output
  expect(job).toContain('sarif-id: ${{ steps.analyze.outputs.sarif-id }}');
});

describe('CI Feedback conclusion', () => {
  it.each([
    { label: 'all successful', overrides: {}, status: 0 },
    {
      label: 'intentional skips',
      overrides: { FULL_SUITE: 'false', UNIT: 'skipped', MIGRATIONS: 'skipped', BUILD: 'skipped' },
      status: 0,
    },
    { label: 'failed quality', overrides: { QUALITY: 'failure' }, status: 1 },
    { label: 'cancelled typecheck', overrides: { TYPECHECK: 'cancelled' }, status: 1 },
    { label: 'unexpected skip', overrides: { UNIT: 'skipped' }, status: 1 },
    { label: 'cancelled suite', overrides: { FULL_SUITE: 'false', BUILD: 'cancelled' }, status: 1 },
    { label: 'failed classifier', overrides: { CHANGES: 'failure' }, status: 1 },
    { label: 'missing classifier output', overrides: { FULL_SUITE: '' }, status: 1 },
  ])('reports $label accurately', ({ overrides, status }) => {
    const workflow = readFileSync(resolve(repository, '.github/workflows/ci.yml'), 'utf8');
    const step = workflow.slice(
      workflow.indexOf('      - name: Determine CI result\n'),
      workflow.indexOf('      - name: Post to harness daemon\n'),
    );
    const script = step
      .slice(step.indexOf('        run: |\n') + '        run: |\n'.length)
      .split('\n')
      .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
      .join('\n');
    const directory = mkdtempSync(resolve(tmpdir(), 'ci-feedback-result-'));
    const output = resolve(directory, 'output');
    try {
      const result = spawnSync('/bin/bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          GITHUB_OUTPUT: output,
          CHANGES: 'success',
          FULL_SUITE: 'true',
          QUALITY: 'success',
          TYPECHECK: 'success',
          UNIT: 'success',
          MIGRATIONS: 'success',
          BUILD: 'success',
          ...overrides,
        },
      });
      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(output, 'utf8')).toContain(`success=${status === 0}\n`);
      expect(workflow).toContain(
        'needs: [changes, quality, typecheck, test-unit, db-migrations, build]',
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
