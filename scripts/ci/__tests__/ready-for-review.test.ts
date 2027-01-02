import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const workflowDir = path.join(repoRoot, '.github/workflows');

interface Workflow {
  name?: string;
  on?: unknown;
  permissions?: unknown;
  jobs?: Record<string, Record<string, unknown>>;
}

const workflows = new Map<string, Workflow>();
for (const file of readdirSync(workflowDir).sort()) {
  if (file.endsWith('.yml') || file.endsWith('.yaml')) {
    workflows.set(file, parse(readFileSync(path.join(workflowDir, file), 'utf8')) as Workflow);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function workflow(file: string): Workflow {
  const value = workflows.get(file);
  if (!value) throw new Error(`missing workflow: ${file}`);
  return value;
}

/** Event types for a trigger, or null when the workflow does not listen to it. */
function eventTypes(w: Workflow, event: string): string[] | null {
  const defaults = ['opened', 'synchronize', 'reopened'];
  const on = w.on;
  if (typeof on === 'string') return on === event ? defaults : null;
  if (Array.isArray(on)) return on.includes(event) ? defaults : null;
  if (!(isRecord(on) && Object.hasOwn(on, event))) return null;
  const config = on[event];
  if (isRecord(config) && config.types !== undefined) {
    if (!Array.isArray(config.types)) throw new Error(`invalid types for ${event}`);
    return config.types.map(String);
  }
  return defaults;
}

const prEvents = ['pull_request', 'pull_request_target'] as const;

// These checks read state outside the head commit, so they re-evaluate when a draft becomes ready.
const readyRefresh: Record<string, string[]> = {
  'backflow-main-into-test.yml': [
    'opened',
    'synchronize',
    'reopened',
    'edited',
    'ready_for_review',
  ],
  'pr-event-relay.yml': [
    'opened',
    'synchronize',
    'reopened',
    'ready_for_review',
    'edited',
    'labeled',
    'unlabeled',
  ],
};

// These checks keep their existing results when a draft becomes ready.
const preserved: Record<string, string[]> = {
  'ci.yml': ['opened', 'synchronize', 'reopened', 'edited'],
  'commit-signatures.yml': ['opened', 'synchronize', 'reopened', 'edited'],
  'copy-guard.yml': ['opened', 'synchronize', 'reopened', 'edited'],
  'deterministic-checks.yml': ['opened', 'synchronize', 'reopened'],
  'docker.yml': ['opened', 'synchronize', 'reopened', 'edited'],
  'drizzle-journal-when.yml': ['opened', 'synchronize', 'reopened', 'edited'],
  'no-submodules.yml': ['opened', 'synchronize', 'reopened', 'edited'],
  'review-controller-validation.yml': ['opened', 'synchronize', 'reopened', 'edited'],
};

function readyListeners(w: Workflow): string[] {
  return prEvents.filter((event) => eventTypes(w, event)?.includes('ready_for_review'));
}

function unlistedReadyListeners(all: Map<string, Workflow>): string[] {
  const result: string[] = [];
  for (const [file, w] of all) {
    for (const event of readyListeners(w)) {
      if (!(Object.hasOwn(readyRefresh, file) && event === 'pull_request')) {
        result.push(`${file} ${event}`);
      }
    }
  }
  return result.sort();
}

describe('ready for review refreshes only checks that read external state', () => {
  it.each(Object.entries(readyRefresh))('%s keeps ready_for_review', (file, types) => {
    const w = workflow(file);
    expect(eventTypes(w, 'pull_request')).toEqual(types);
    expect(eventTypes(w, 'pull_request')).toContain('ready_for_review');
    expect(eventTypes(w, 'pull_request_target')).toBeNull();
  });

  it.each(
    Object.entries(preserved),
  )('%s does not run on ready_for_review and keeps every other reviewed event', (file, types) => {
    const w = workflow(file);
    const event = file === 'commit-signatures.yml' ? 'pull_request_target' : 'pull_request';
    expect(eventTypes(w, event)).toEqual(types);
    expect(readyListeners(w), file).toEqual([]);
  });

  it('rejects ready_for_review in every workflow that is not allowlisted', () => {
    expect(workflows.size).toBeGreaterThan(0);
    expect(Object.keys(readyRefresh).filter((file) => Object.hasOwn(preserved, file))).toEqual([]);
    expect(unlistedReadyListeners(workflows)).toEqual([]);
  });

  it.each(prEvents)('detects an unlisted workflow that adds ready_for_review to %s', (event) => {
    const added = new Map(workflows);
    added.set('unlisted-workflow.yml', {
      on: { [event]: { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] } },
    });
    expect(unlistedReadyListeners(added)).toContain(`unlisted-workflow.yml ${event}`);
  });

  it.each(['opened', 'synchronize', 'reopened'])('keeps every check running on %s', (action) => {
    for (const [file, w] of workflows) {
      for (const event of prEvents) {
        const types = eventTypes(w, event);
        if (types !== null) expect(types, `${file} ${event}`).toContain(action);
      }
    }
  });

  it('does not make pull request workflows depend on draft status', () => {
    for (const [file, w] of workflows) {
      for (const job of Object.values(w.jobs ?? {})) {
        const text = JSON.stringify(job);
        expect(text.includes('pull_request.draft'), file).toBe(false);
        expect(text.includes("pull_request['draft']"), file).toBe(false);
      }
    }
  });

  it('keeps the two refreshing workflows scoped to their reviewed branches', () => {
    expect(workflow('pr-event-relay.yml')).toMatchObject({
      name: 'PR Event Relay',
      on: { pull_request: { branches: ['test', 'main'] } },
      permissions: {},
    });
    const backflow = workflow('backflow-main-into-test.yml');
    expect(backflow.on).toMatchObject({ pull_request: { branches: ['test'] } });
    expect(backflow.jobs?.backflow).toMatchObject({
      uses: expect.stringContaining('.github/workflows/backflow-reusable.yml@'),
    });
  });

  it('delivers the relay to the security review gate and the other reviewed consumers once', () => {
    const consumers: Record<string, string[]> = {};
    for (const [file, w] of workflows) {
      if (!(isRecord(w.on) && isRecord(w.on.workflow_run))) continue;
      const run = w.on.workflow_run;
      const source = run.workflows;
      const list = Array.isArray(source)
        ? source.map(String)
        : typeof source === 'string'
          ? [source]
          : [];
      if (list.some((name) => name === 'PR Event Relay' || name.includes('*'))) {
        consumers[file] = list;
        expect(run.types, file).toEqual(['completed']);
      }
    }
    expect(consumers).toEqual({
      'check-client-leaks-publisher.yml': ['PR Event Relay'],
      'duplicate-open-pr.yml': ['PR Event Relay'],
      'issue-leak-scan.yml': ['PR Event Relay'],
      'sec-audit-label-guard.yml': ['PR Event Relay'],
      'security-review-gate.yml': ['PR Event Relay'],
      'trusted-gate-judge.yml': ['PR Event Relay'],
      'trusted-reviewer.yml': ['PR Event Relay'],
    });
  });

  it.each([
    ['promotion-gate.yml', 'promotion-gate'],
    ['ci.yml', 'Quality'],
    ['ci.yml', 'Typecheck'],
    ['ci.yml', 'Unit Tests'],
    ['ci.yml', 'Build'],
    ['ci.yml', 'Integration Tests'],
    ['ci.yml', 'E2E Smoke'],
    ['ci.yml', 'Accessibility (E2E)'],
    ['ci.yml', 'Coverage'],
    ['ci.yml', 'Visual Regression (E2E)'],
    ['ci.yml', 'Drizzle Migrations'],
    ['security.yml', 'Security Gate'],
    ['security.yml', 'Secret Scanning (Gitleaks)'],
    ['security.yml', 'CodeQL'],
    ['security.yml', 'Dependency Review'],
    ['no-submodules.yml', 'Submodule Audit'],
    ['docker.yml', 'Docker images'],
    ['backflow-merge-method-guard.yml', 'Backflow merge-commit policy'],
  ])('%s keeps the required check %s', (file, check) => {
    const names = Object.entries(workflow(file).jobs ?? {}).map(([id, job]) => job.name ?? id);
    expect(names).toContain(check);
  });

  it('runs this regression guard in the required Quality job', () => {
    const quality = workflow('ci.yml').jobs?.quality ?? {};
    expect(quality.if).toBeUndefined();
    expect(quality['continue-on-error']).toBeUndefined();
    const steps = Array.isArray(quality.steps) ? quality.steps.filter(isRecord) : [];
    const matching = steps.filter(
      (step) =>
        typeof step.run === 'string' &&
        step.run.includes('scripts/ci/__tests__/ready-for-review.test.ts'),
    );
    expect(matching).toHaveLength(1);
    const step = matching[0];
    expect(step?.name).toBe('Head contract tests (before base judges are copied)');
    expect(step?.if).toBeUndefined();
    expect(step?.['continue-on-error']).toBeUndefined();
    expect(String(step?.run)).toMatch(
      /pnpm exec vitest run \\\n(?:\s+\S+ \\\n)*\s+scripts\/ci\/__tests__\/ready-for-review\.test\.ts\b/,
    );
    expect(String(step?.run)).toContain('set -euo pipefail');
  });

  it('classifies the regression test and the CI and relay workflows as security sensitive', () => {
    for (const file of [
      'scripts/validate/security-paths.shared.json',
      'packages/security/src/security-paths.shared.json',
    ]) {
      const data = JSON.parse(readFileSync(path.join(repoRoot, file), 'utf8')) as {
        markers: string[];
      };
      for (const protectedFile of [
        'scripts/ci/__tests__/ready-for-review.test.ts',
        'scripts/ci/__tests__/relay-gate.test.ts',
        '.github/workflows/ci.yml',
        '.github/workflows/pr-event-relay.yml',
      ]) {
        expect(
          data.markers.some((marker) => protectedFile.includes(marker)),
          `${file}: ${protectedFile}`,
        ).toBe(true);
      }
    }
  });

  it('keeps the regression test and the relay in the fixed reviewer protection lists', () => {
    const source = readFileSync(
      path.join(repoRoot, 'apps/review-controller/src/local/prechecks.ts'),
      'utf8',
    );
    const protectedScripts = source.match(
      /export const PROTECTED_SCRIPT_PREFIXES[^=]*= Object\.freeze\(\[([\s\S]*?)\]\);/,
    );
    expect(protectedScripts?.[1]).toContain("'scripts/ci/'");
    const reviewerPaths = source.match(
      /export const REVIEWER_OR_GATE_PATHS[^=]*= Object\.freeze\(\[([\s\S]*?)\]\);/,
    );
    expect(reviewerPaths?.[1]).toContain("'.github/workflows/pr-event-relay'");
  });
});
