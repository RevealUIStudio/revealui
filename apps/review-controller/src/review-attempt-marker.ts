/**
 * Durable record that the trusted reviewer already tried one exact head and
 * did not finish. The scheduled sweep reads it to avoid paying for the same
 * failing review again. It is a skip signal only: it never counts as a review,
 * never feeds a receipt, and a missing or forged marker can at worst cause one
 * extra model call or one skipped sweep review, never an approval.
 */
export const ATTEMPT_MARKER_PREFIX = 'trusted-reviewer-attempt ';

export interface AttemptMarkerInput {
  repositoryId: number;
  pullRequest: number;
  headSha: string;
}

interface AttemptRecord extends AttemptMarkerInput {
  version: 1;
  code: string;
}

const CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

export function buildAttemptMarkerBody(input: AttemptMarkerInput & { code: string }): string {
  const code = CODE_PATTERN.test(input.code) ? input.code : 'reviewer_error';
  const record: AttemptRecord = {
    version: 1,
    repositoryId: input.repositoryId,
    pullRequest: input.pullRequest,
    headSha: input.headSha,
    code,
  };
  return [
    `${ATTEMPT_MARKER_PREFIX}${JSON.stringify(record)}`,
    '',
    `The automated review did not finish for this head (${code}). The scheduled sweep will not retry this head. Rerun the PR Event Relay workflow or push a new commit to review it again.`,
  ].join('\n');
}

export function matchesAttemptMarker(body: string, expected: AttemptMarkerInput): boolean {
  const firstLine = body.split('\n', 1)[0] ?? '';
  if (!firstLine.startsWith(ATTEMPT_MARKER_PREFIX)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine.slice(ATTEMPT_MARKER_PREFIX.length));
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  return (
    Object.keys(record).sort().join(',') === 'code,headSha,pullRequest,repositoryId,version' &&
    record.version === 1 &&
    record.repositoryId === expected.repositoryId &&
    record.pullRequest === expected.pullRequest &&
    record.headSha === expected.headSha &&
    typeof record.code === 'string' &&
    CODE_PATTERN.test(record.code)
  );
}
