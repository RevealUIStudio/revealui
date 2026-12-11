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
  role: 'controller' | 'reviewer' | 'fetcher' = 'controller',
) {
  // The laptop fetch stage holds a separate read only App: it can never mint a write permission.
  if (role === 'fetcher') return { contents: 'read' as const, pull_requests: 'read' as const };
  if (role === 'reviewer') return { contents: 'read' as const, pull_requests: 'write' as const };
  return {
    ...GITHUB_INSTALLATION_PERMISSIONS,
    ...(receiptEvaluationEnabled ? { actions: 'read' as const } : {}),
  };
}
