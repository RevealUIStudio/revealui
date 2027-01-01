import { getSession } from '@revealui/auth/server';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { canOpenRevenuePage } from '@/lib/access/billing-operator';

export const dynamic = 'force-dynamic';

/**
 * Server-side page gate from the session user, not the role cookie.
 * The matching API route enforces the same rule.
 */
export default async function Layout({ children }: { children: ReactNode }) {
  const session = await getSession(new Headers(await headers()));
  if (!canOpenRevenuePage(session?.user ?? null)) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center p-6">
        <div className="rounded-lg border border-error/30 bg-error/10 p-6 text-center">
          <h2 className="text-lg font-semibold text-error">Access Denied</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            You do not have access to revenue metrics.
          </p>
        </div>
      </div>
    );
  }
  return children;
}
