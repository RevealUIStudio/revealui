import { publisherControl, publisherPath } from './publisher-manifest.js';
import { MAX_REVIEW_BLOB_BYTES, MAX_REVIEW_FILES } from './review-limits.js';
/** Protected App scope shared by webhook validation and installation-token minting. */
export const GITHUB_APP_WEBHOOK_EVENTS = [
  'pull_request',
  'pull_request_review',
  'check_run',
  'check_suite',
  'merge_group',
] as const;

/** Request this subset when minting each installation token. */
export const GITHUB_INSTALLATION_PERMISSIONS = Object.freeze({
  checks: 'write',
  contents: 'read',
  merge_queues: 'read',
  pull_requests: 'write',
} as const);

export function installationPermissions(
  receiptEvaluationEnabled: boolean,
  role: 'controller' | 'reviewer' | 'publisher' = 'controller',
  codeqlEvidenceEnabled = false,
) {
  if (role === 'publisher') return { contents: 'write' as const, pull_requests: 'write' as const };
  if (role === 'reviewer') return { contents: 'read' as const, pull_requests: 'write' as const };
  return {
    ...GITHUB_INSTALLATION_PERMISSIONS,
    ...(receiptEvaluationEnabled ? { actions: 'read' as const } : {}),
    ...(receiptEvaluationEnabled && codeqlEvidenceEnabled
      ? { security_events: 'read' as const }
      : {}),
  };
}

export interface PublisherIdentity {
  controllerAppId: number;
  reviewerAppId: number;
  botId: number;
  botLogin: string;
  baseBranch: string;
}
export const PUBLISHER_BRANCH_PREFIX = 'revealfleet/publish/';
export const publisherBranch = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^revealfleet\/publish\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    value,
  );

/** Installation scope cannot express publish-only. Deny all other operations before authentication. */
export function publisherApiOperation(
  path: string,
  method: string,
  body: unknown,
  baseBranch: string,
): boolean {
  const record = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const keys = (value: unknown, expected: string[]) =>
    record(value) && Object.keys(value).sort().join(',') === expected.sort().join(',');
  const sha = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
  if (method === 'GET' && body === undefined)
    return (
      path === '' ||
      path === `git/ref/heads/${baseBranch}` ||
      /^git\/(blobs|trees|commits)\/[a-f0-9]{40}$/.test(path) ||
      /^commits\/[a-f0-9]{40}$/.test(path) ||
      (path.startsWith('git/ref/heads/') && publisherBranch(path.slice('git/ref/heads/'.length))) ||
      /^pulls\/[1-9][0-9]*$/.test(path)
    );
  if (method !== 'POST' || !record(body)) return false;
  if (path === 'git/blobs')
    return (
      keys(body, ['content', 'encoding']) &&
      typeof body.content === 'string' &&
      body.content.length <= Math.ceil(MAX_REVIEW_BLOB_BYTES / 3) * 4 &&
      Buffer.from(body.content, 'base64').toString('base64') === body.content &&
      body.encoding === 'base64'
    );
  if (path === 'git/trees')
    return (
      keys(body, ['base_tree', 'tree']) &&
      sha(body.base_tree) &&
      Array.isArray(body.tree) &&
      body.tree.length > 0 &&
      body.tree.length <= MAX_REVIEW_FILES &&
      body.tree.every(
        (entry) =>
          keys(entry, ['path', 'mode', 'type', 'sha']) &&
          record(entry) &&
          publisherPath(entry.path) &&
          ['100644', '100755'].includes(String(entry.mode)) &&
          entry.type === 'blob' &&
          (entry.sha === null || sha(entry.sha)),
      )
    );
  if (path === 'git/commits')
    return (
      keys(body, ['message', 'tree', 'parents']) &&
      typeof body.message === 'string' &&
      /^revealfleet publication [a-f0-9]{64}$/.test(body.message) &&
      sha(body.tree) &&
      Array.isArray(body.parents) &&
      body.parents.length === 1 &&
      sha(body.parents[0])
    );
  if (path === 'git/refs')
    return (
      keys(body, ['ref', 'sha']) &&
      typeof body.ref === 'string' &&
      body.ref.startsWith('refs/heads/') &&
      publisherBranch(body.ref.slice('refs/heads/'.length)) &&
      sha(body.sha)
    );
  if (path === 'pulls')
    return (
      keys(body, ['title', 'body', 'head', 'base', 'draft', 'maintainer_can_modify']) &&
      typeof body.title === 'string' &&
      Boolean(body.title.trim()) &&
      body.title.length <= 256 &&
      !publisherControl(body.title) &&
      typeof body.body === 'string' &&
      Buffer.byteLength(body.body) <= 4096 &&
      !publisherControl(body.body, true) &&
      publisherBranch(body.head) &&
      body.base === baseBranch &&
      body.draft === true &&
      body.maintainer_can_modify === false
    );
  return false;
}
