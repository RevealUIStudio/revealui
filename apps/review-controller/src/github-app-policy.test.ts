import { describe, expect, it } from 'vitest';
import { installationPermissions } from './github-app-policy.js';

describe('installation permissions by role', () => {
  it('keeps the laptop fetch stage read only and the reviewer to one write', () => {
    expect(installationPermissions(false, 'fetcher')).toEqual({
      contents: 'read',
      pull_requests: 'read',
    });
    expect(installationPermissions(true, 'fetcher')).toEqual({
      contents: 'read',
      pull_requests: 'read',
    });
    expect(installationPermissions(false, 'reviewer')).toEqual({
      contents: 'read',
      pull_requests: 'write',
    });
    expect(Object.values(installationPermissions(false)).includes('write')).toBe(true);
  });
});
