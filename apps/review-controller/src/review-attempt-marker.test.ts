import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_MARKER_PREFIX,
  buildAttemptMarkerBody,
  matchesAttemptMarker,
} from './review-attempt-marker.js';

const head = 'a'.repeat(40);
const key = { repositoryId: 300, pullRequest: 7, headSha: head };

describe('review attempt marker', () => {
  it('round-trips for the exact repository, pull request and head only', () => {
    const body = buildAttemptMarkerBody({ ...key, code: 'invalid_model_review' });
    expect(body.startsWith(ATTEMPT_MARKER_PREFIX)).toBe(true);
    expect(body).not.toContain('\u2014');
    expect(matchesAttemptMarker(body, key)).toBe(true);
    expect(matchesAttemptMarker(body, { ...key, headSha: 'b'.repeat(40) })).toBe(false);
    expect(matchesAttemptMarker(body, { ...key, pullRequest: 8 })).toBe(false);
    expect(matchesAttemptMarker(body, { ...key, repositoryId: 301 })).toBe(false);
  });

  it('replaces an unsafe failure code instead of writing it', () => {
    const body = buildAttemptMarkerBody({ ...key, code: 'bad code\n{"x":1}' });
    expect(body).toContain('reviewer_error');
    expect(matchesAttemptMarker(body, key)).toBe(true);
  });

  it('rejects text that is not exactly one marker record on the first line', () => {
    const good = JSON.stringify({ version: 1, ...key, code: 'x' });
    expect(matchesAttemptMarker(`${ATTEMPT_MARKER_PREFIX}${good}`, key)).toBe(true);
    expect(matchesAttemptMarker(`note\n${ATTEMPT_MARKER_PREFIX}${good}`, key)).toBe(false);
    expect(matchesAttemptMarker(`${ATTEMPT_MARKER_PREFIX}{`, key)).toBe(false);
    expect(matchesAttemptMarker(`${ATTEMPT_MARKER_PREFIX}[]`, key)).toBe(false);
    expect(
      matchesAttemptMarker(
        `${ATTEMPT_MARKER_PREFIX}${JSON.stringify({ version: 1, ...key, code: 'x', extra: 1 })}`,
        key,
      ),
    ).toBe(false);
    expect(
      matchesAttemptMarker(
        `${ATTEMPT_MARKER_PREFIX}${JSON.stringify({ version: 2, ...key, code: 'x' })}`,
        key,
      ),
    ).toBe(false);
    expect(matchesAttemptMarker('', key)).toBe(false);
  });
});
