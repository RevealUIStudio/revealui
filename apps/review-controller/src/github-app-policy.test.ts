import { describe, expect, it } from 'vitest';
import { installationPermissions } from './github-app-policy.js';

describe('installation permission boundaries', () => {
  it('keeps the reviewer independent of controller evidence permissions', () => {
    expect(installationPermissions(true, 'reviewer', true)).toEqual({
      contents: 'read',
      pull_requests: 'write',
    });
  });

  it('requires both receipt evaluation and explicit opt-in for code scanning reads', () => {
    expect(installationPermissions(false, 'controller', true)).not.toHaveProperty(
      'security_events',
    );
    expect(installationPermissions(true, 'controller', false)).not.toHaveProperty(
      'security_events',
    );
    expect(installationPermissions(true, 'controller', true)).toMatchObject({
      actions: 'read',
      security_events: 'read',
    });
  });

  it('never grants publishing, administration, workflow writes or a merge bypass', () => {
    const permissions = installationPermissions(true, 'controller', true);
    expect(permissions.contents).toBe('read');
    expect(permissions.actions).toBe('read');
    expect(permissions).not.toHaveProperty('administration');
    expect(permissions).not.toHaveProperty('workflows');
  });
});
