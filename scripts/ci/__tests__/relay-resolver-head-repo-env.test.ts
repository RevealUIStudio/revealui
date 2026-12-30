import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// The relay resolver (scripts/ci/resolve-relay-pr.mjs) refuses to run without
// HEAD_REPO. Every workflow step that runs it must therefore pass HEAD_REPO in
// its own step env. The workflow files are read with the yaml parser (a real
// YAML parser, declared in the root package.json devDependencies), and the run
// script is checked with a plain substring test, so no regular expression is
// authored here.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RESOLVER = 'scripts/ci/resolve-relay-pr.mjs';
const HEAD_REPO_VALUE = ['$', '{{ github.event.workflow_run.head_repository.full_name }}'].join('');

interface ResolverStep {
  file: string;
  job: string;
  step: string;
  headRepo: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isYamlFile(name: string): boolean {
  return name.endsWith('.yml') || name.endsWith('.yaml');
}

function listWorkflowFiles(): string[] {
  const workflowsDir = path.join(repoRoot, '.github/workflows');
  const workflows = readdirSync(workflowsDir)
    .filter(isYamlFile)
    .map((name) => path.join('.github/workflows', name));
  const actionsDir = path.join(repoRoot, '.github/actions');
  const actions = readdirSync(actionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      ['action.yml', 'action.yaml']
        .map((name) => path.join('.github/actions', entry.name, name))
        .filter((rel) => existsSync(path.join(repoRoot, rel))),
    );
  return [...workflows, ...actions].sort();
}

function collectFromSteps(file: string, job: string, steps: unknown, out: ResolverStep[]): void {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    const run = step.run;
    if (typeof run !== 'string' || !run.includes(RESOLVER)) continue;
    const env = step.env;
    const headRepo = isRecord(env) && typeof env.HEAD_REPO === 'string' ? env.HEAD_REPO : null;
    out.push({
      file,
      job,
      step: typeof step.name === 'string' ? step.name : '(unnamed step)',
      headRepo,
    });
  }
}

function findResolverSteps(): { steps: ResolverStep[]; parsed: number } {
  const steps: ResolverStep[] = [];
  let parsed = 0;
  for (const file of listWorkflowFiles()) {
    const source = readFileSync(path.join(repoRoot, file), 'utf8');
    const doc: unknown = parse(source);
    if (!isRecord(doc)) {
      throw new Error(`${file}: YAML document is not a mapping`);
    }
    parsed += 1;
    const jobs = doc.jobs;
    if (isRecord(jobs)) {
      for (const [jobId, job] of Object.entries(jobs)) {
        if (!isRecord(job)) continue;
        collectFromSteps(file, jobId, job.steps, steps);
      }
    }
    // Composite actions keep their steps under runs.steps.
    const runs = doc.runs;
    if (isRecord(runs)) {
      collectFromSteps(file, 'composite', runs.steps, steps);
    }
  }
  return { steps, parsed };
}

const describeStep = (s: ResolverStep): string => `${s.file} job ${s.job}, step "${s.step}"`;

describe('every relay resolver step passes HEAD_REPO', () => {
  it('parses every workflow and composite action as YAML', () => {
    const { parsed } = findResolverSteps();
    expect(parsed).toBe(listWorkflowFiles().length);
    expect(parsed).toBeGreaterThan(10);
  });

  it('finds the resolver steps in all four relay workflows', () => {
    const { steps } = findResolverSteps();
    const files = [...new Set(steps.map((s) => s.file))].sort();
    expect(files).toEqual([
      '.github/workflows/check-client-leaks-publisher.yml',
      '.github/workflows/security-review-gate.yml',
      '.github/workflows/trusted-gate-judge.yml',
      '.github/workflows/trusted-reviewer.yml',
    ]);
  });

  it('sets env HEAD_REPO on the step itself for every step that runs resolve-relay-pr.mjs', () => {
    const { steps } = findResolverSteps();
    expect(steps.length).toBeGreaterThan(0);
    const missing = steps.filter((s) => s.headRepo === null).map(describeStep);
    expect(missing).toEqual([]);
  });

  it('binds HEAD_REPO to the relay run head repository in every resolver step', () => {
    const { steps } = findResolverSteps();
    const wrong = steps
      .filter((s) => s.headRepo !== HEAD_REPO_VALUE)
      .map((s) => `${describeStep(s)}: HEAD_REPO=${String(s.headRepo)}`);
    expect(wrong).toEqual([]);
  });
});
