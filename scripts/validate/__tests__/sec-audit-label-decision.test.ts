import { describe, expect, it } from 'vitest';

const { decide, checkState, CLEAR_LABEL } = require('../sec-audit-label-decision.cjs');

const green = (name: string) => ({ name, conclusion: 'SUCCESS', status: 'COMPLETED' });
const red = (name: string) => ({ name, conclusion: 'FAILURE', status: 'COMPLETED' });
const pending = (name: string) => ({ name, conclusion: null, status: 'IN_PROGRESS' });
const cancelled = (name: string) => ({ name, conclusion: 'CANCELLED', status: 'COMPLETED' });

const ALL = ['Security Gate', 'CodeQL', 'Secret Scanning (Gitleaks)', 'Dependency Review'];
const allGreen = () => ALL.map(green);

describe('checkState', () => {
  it('green when a SUCCESS entry exists', () => {
    expect(checkState([green('CodeQL')], 'CodeQL')).toBe('ok');
  });
  it('failing on a definitive failure', () => {
    expect(checkState([red('CodeQL')], 'CodeQL')).toBe('failing');
  });
  it('missing when the check is absent', () => {
    expect(checkState([green('Other')], 'CodeQL')).toBe('missing');
  });
  it('pending when in progress', () => {
    expect(checkState([pending('CodeQL')], 'CodeQL')).toBe('pending');
  });
  it('cancelled-alongside-success is ok, not failing (fleet superseded rule)', () => {
    expect(checkState([cancelled('CodeQL'), green('CodeQL')], 'CodeQL')).toBe('ok');
  });
  it('failure-alongside-success still fails', () => {
    expect(checkState([green('CodeQL'), red('CodeQL')], 'CodeQL')).toBe('failing');
  });
});

describe('decide', () => {
  it('REVOKES when the label is present and an audit check is failing', () => {
    const r = decide({
      checkRuns: [...allGreen().slice(0, 3), red('Dependency Review')],
      labels: [CLEAR_LABEL],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).toContain('Dependency Review');
  });
  it('SKIPS (never revokes) when the audit is fully green', () => {
    expect(decide({ checkRuns: allGreen(), labels: [CLEAR_LABEL] }).action).toBe('skip');
  });
  it('SKIPS a pending audit — no false revoke during the in-flight window', () => {
    const runs = [...allGreen().slice(0, 3), pending('Dependency Review')];
    expect(decide({ checkRuns: runs, labels: [CLEAR_LABEL] }).action).toBe('skip');
  });
  it('SKIPS a missing audit check (conservative)', () => {
    expect(decide({ checkRuns: allGreen().slice(0, 3), labels: [CLEAR_LABEL] }).action).toBe(
      'skip',
    );
  });
  it('SKIPS when the clearance label is not present', () => {
    expect(decide({ checkRuns: [red('CodeQL')], labels: ['bug'] }).action).toBe('skip');
  });
  it('REVOKES when a former exemption label is present and an audit check is failing', () => {
    const r = decide({
      checkRuns: [red('CodeQL')],
      labels: [CLEAR_LABEL, 'sec-audit-override'],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).not.toContain('override');
  });
  it('REVOKES when a leftover killSwitch field is set and an audit check is failing', () => {
    const r = decide({
      checkRuns: [red('CodeQL')],
      labels: [CLEAR_LABEL],
      killSwitch: true,
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).not.toContain('SEC_AUDIT_GATE_DISABLED');
  });
  it('accepts GitHub label objects, not just strings', () => {
    const r = decide({ checkRuns: [red('CodeQL')], labels: [{ name: CLEAR_LABEL }] });
    expect(r.action).toBe('revoke');
  });
});

const RC_MARKER = '<!-- guardrail2-verdict: REQUEST-CHANGES -->';
const AP_MARKER = '<!-- guardrail2-verdict: APPROVE -->';
const rcComment = (login: string, ts: string) => ({
  author: { login },
  createdAt: ts,
  body: `## Guardrail-2 verdict: REQUEST-CHANGES\n\n${RC_MARKER}`,
});
const apComment = (login: string, ts: string) => ({
  author: { login },
  createdAt: ts,
  body: `## Guardrail-2 verdict: APPROVE\n\n${AP_MARKER}`,
});

describe('decide — guardrail-2 REQUEST-CHANGES revoke (revealui#1910)', () => {
  it('REVOKES a clearance label with a live REQUEST-CHANGES, even with a green audit', () => {
    const r = decide({
      checkRuns: allGreen(),
      labels: [CLEAR_LABEL],
      prAuthor: 'RevealUIStudio',
      comments: [
        apComment('RevealUIStudio', '2026-07-17T00:04:57Z'),
        rcComment('RevealUIStudio', '2026-07-17T00:13:55Z'),
      ],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).toContain('REQUEST-CHANGES');
  });
  it('SKIPS once a later APPROVE resolves the REQUEST-CHANGES', () => {
    const r = decide({
      checkRuns: allGreen(),
      labels: [CLEAR_LABEL],
      prAuthor: 'RevealUIStudio',
      comments: [
        rcComment('RevealUIStudio', '2026-07-17T00:13:55Z'),
        apComment('RevealUIStudio', '2026-07-17T00:20:00Z'),
      ],
    });
    expect(r.action).toBe('skip');
  });
  it('REVOKES a live REQUEST-CHANGES even when a former exemption label is present', () => {
    const r = decide({
      checkRuns: allGreen(),
      labels: [CLEAR_LABEL, 'sec-audit-override'],
      prAuthor: 'RevealUIStudio',
      comments: [rcComment('RevealUIStudio', '2026-07-17T00:13:55Z')],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).toContain('REQUEST-CHANGES');
  });
  it('REVOKES a live REQUEST-CHANGES even when a leftover killSwitch field is set', () => {
    const r = decide({
      killSwitch: true,
      checkRuns: allGreen(),
      labels: [CLEAR_LABEL],
      prAuthor: 'RevealUIStudio',
      comments: [rcComment('RevealUIStudio', '2026-07-17T00:13:55Z')],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).toContain('REQUEST-CHANGES');
  });
  it('SKIPS when there is no clearance label, regardless of a REQUEST-CHANGES', () => {
    const r = decide({
      checkRuns: allGreen(),
      labels: ['bug'],
      prAuthor: 'RevealUIStudio',
      comments: [rcComment('RevealUIStudio', '2026-07-17T00:13:55Z')],
    });
    expect(r.action).toBe('skip');
  });
});

// GitHub REST check-runs shape, as forwarded by sec-audit-label-guard.yml:
// lowercase conclusion and status (repos/{owner}/{repo}/commits/{sha}/check-runs).
const rest = (name: string, conclusion: string | null, status = 'completed') => ({
  name,
  conclusion,
  status,
});
const restAllGreen = () => ALL.map((n) => rest(n, 'success'));

describe('checkState with the REST lowercase shape', () => {
  it.each([
    'failure',
    'timed_out',
    'action_required',
    'startup_failure',
  ])('failing on REST conclusion %s', (conclusion) => {
    expect(checkState([rest('CodeQL', conclusion)], 'CodeQL')).toBe('failing');
  });
  it('ok on REST success', () => {
    expect(checkState([rest('Security Gate', 'success')], 'Security Gate')).toBe('ok');
  });
  it.each([
    'cancelled',
    'skipped',
    'neutral',
    'stale',
  ])('pending on REST %s alone (not a definitive failure)', (conclusion) => {
    expect(checkState([rest('CodeQL', conclusion)], 'CodeQL')).toBe('pending');
  });
  it('ok on REST cancelled alongside REST success', () => {
    expect(checkState([rest('CodeQL', 'cancelled'), rest('CodeQL', 'success')], 'CodeQL')).toBe(
      'ok',
    );
  });
  it('failing on REST failure alongside REST success', () => {
    expect(checkState([rest('CodeQL', 'success'), rest('CodeQL', 'failure')], 'CodeQL')).toBe(
      'failing',
    );
  });
  it.each([
    'queued',
    'in_progress',
    'waiting',
    'requested',
    'pending',
  ])('pending while REST status is %s and there is no conclusion yet', (status) => {
    expect(checkState([rest('CodeQL', null, status)], 'CodeQL')).toBe('pending');
  });
});

describe('checkState fails closed on unknown values', () => {
  it('failing on a completed run with no conclusion', () => {
    expect(checkState([rest('CodeQL', null, 'completed')], 'CodeQL')).toBe('failing');
  });
  it('failing on an unknown conclusion', () => {
    expect(checkState([rest('CodeQL', 'exploded')], 'CodeQL')).toBe('failing');
  });
  it('failing on a mixed-case conclusion outside the closed mapping', () => {
    expect(checkState([rest('CodeQL', 'Failure')], 'CodeQL')).toBe('failing');
  });
  it('failing on an unknown status', () => {
    expect(checkState([rest('CodeQL', 'success', 'paused')], 'CodeQL')).toBe('failing');
  });
  it('failing when the status is missing', () => {
    expect(checkState([{ name: 'CodeQL', conclusion: 'success' }], 'CodeQL')).toBe('failing');
  });
  it('failing on a non-string conclusion', () => {
    expect(checkState([{ name: 'CodeQL', conclusion: 1, status: 'completed' }], 'CodeQL')).toBe(
      'failing',
    );
  });
  it.each([
    'constructor',
    '__proto__',
    'toString',
  ])('failing on the inherited object key %s as conclusion', (conclusion) => {
    expect(checkState([rest('CodeQL', conclusion)], 'CodeQL')).toBe('failing');
  });
  it('failing when an unknown entry sits alongside a success', () => {
    expect(checkState([rest('CodeQL', 'success'), rest('CodeQL', 'exploded')], 'CodeQL')).toBe(
      'failing',
    );
  });
});

describe('checkState with the GraphQL uppercase shape', () => {
  it.each([
    'FAILURE',
    'TIMED_OUT',
    'ACTION_REQUIRED',
    'STARTUP_FAILURE',
    'ERROR',
  ])('failing on GraphQL conclusion %s', (conclusion) => {
    expect(checkState([{ name: 'CodeQL', conclusion, status: 'COMPLETED' }], 'CodeQL')).toBe(
      'failing',
    );
  });
  it('pending while GraphQL status is QUEUED and there is no conclusion yet', () => {
    expect(checkState([{ name: 'CodeQL', conclusion: null, status: 'QUEUED' }], 'CodeQL')).toBe(
      'pending',
    );
  });
});

describe('decide with the REST lowercase shape', () => {
  it('REVOKES when the label is present and a REST audit check is failure', () => {
    const r = decide({
      checkRuns: [
        ...restAllGreen().slice(0, 1),
        rest('CodeQL', 'failure'),
        ...restAllGreen().slice(2),
      ],
      labels: [CLEAR_LABEL],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).toContain('CodeQL');
  });
  it('REVOKES on a REST timed_out audit check', () => {
    const r = decide({
      checkRuns: [...restAllGreen().slice(0, 3), rest('Dependency Review', 'timed_out')],
      labels: [CLEAR_LABEL],
    });
    expect(r.action).toBe('revoke');
    expect(r.reason).toContain('Dependency Review');
  });
  it('REVOKES when a REST audit check is completed with an unknown conclusion', () => {
    const r = decide({
      checkRuns: [...restAllGreen().slice(0, 3), rest('Dependency Review', 'exploded')],
      labels: [CLEAR_LABEL],
    });
    expect(r.action).toBe('revoke');
  });
  it('SKIPS when every REST audit check is success', () => {
    expect(decide({ checkRuns: restAllGreen(), labels: [CLEAR_LABEL] }).action).toBe('skip');
  });
  it('SKIPS a REST audit still in progress', () => {
    const runs = [...restAllGreen().slice(0, 3), rest('Dependency Review', null, 'in_progress')];
    expect(decide({ checkRuns: runs, labels: [CLEAR_LABEL] }).action).toBe('skip');
  });
  it('SKIPS a REST cancelled duplicate alongside a REST success', () => {
    const runs = [...restAllGreen(), rest('CodeQL', 'cancelled')];
    expect(decide({ checkRuns: runs, labels: [CLEAR_LABEL] }).action).toBe('skip');
  });
  it('SKIPS a REST failure when the clearance label is not present', () => {
    expect(decide({ checkRuns: [rest('CodeQL', 'failure')], labels: ['bug'] }).action).toBe('skip');
  });
});
