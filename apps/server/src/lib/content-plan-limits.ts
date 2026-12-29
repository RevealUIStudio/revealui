/**
 * Server HTTP adapter for the content plan limits shared with the admin app.
 */

import * as shared from '@revealui/auth/content-plan-limits';
import { HTTPException } from 'hono/http-exception';

export class PlanLimitError extends HTTPException {
  readonly code = 'PLAN_LIMIT_REACHED';
  constructor(message: string) {
    super(403, { message });
  }
}

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof shared.PlanLimitError ||
      (error instanceof Error && 'code' in error && error.code === 'PLAN_LIMIT_REACHED')
    ) {
      throw error instanceof PlanLimitError ? error : new PlanLimitError(error.message);
    }
    throw error;
  }
}

function adapt<A extends unknown[], T>(fn: (...args: A) => Promise<T>) {
  return (...args: A): Promise<T> => call(() => fn(...args));
}

export const resolveContentPlan = shared.resolveContentPlan;
export const countsTowardPageLimit = shared.countsTowardPageLimit;
export const assertSiteWithinPlan = adapt(shared.assertSiteWithinPlan);
export const assertPageWithinPlan = adapt(shared.assertPageWithinPlan);
export const assertRestoredSitePagesWithinPlan = adapt(shared.assertRestoredSitePagesWithinPlan);
export const assertPublishingSessionWithinPlan = adapt(shared.assertPublishingSessionWithinPlan);
