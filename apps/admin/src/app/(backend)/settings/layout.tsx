import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { isAdminRole } from '@/lib/access/roles/isAdminRole';
import { ROLE_COOKIE } from '@/lib/utils/session-cookies';
import { SettingsNav } from './SettingsNav';

/**
 * Settings shell. The proxy lets every signed-in user open the personal
 * Account and Security pages, and keeps the workspace pages (SSO, API Keys,
 * Local AI) admin-only. The role cookie is httpOnly, so read it here on the
 * server and pass the result to the client nav, which hides the workspace
 * tabs from non-admin users. The proxy stays the gate for direct URLs.
 */
export default async function SettingsLayout({ children }: { children: ReactNode }) {
  const role = (await cookies()).get(ROLE_COOKIE)?.value ?? '';
  return <SettingsNav isAdmin={isAdminRole(role)}>{children}</SettingsNav>;
}
