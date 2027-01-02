import {
  allowsUnattendedCheckout,
  ENTERPRISE_SALES_HREF,
  type LicenseTierId,
} from '@revealui/contracts/pricing';
import { HTTPException } from 'hono/http-exception';

/**
 * Enterprise subscription is sales-assisted. A crafted POST with an
 * Enterprise price id must not open Stripe Checkout or apply a mid-cycle
 * upgrade. Max subscription remains self-serve.
 */
export function assertUnattendedCheckoutAllowed(tier: string): void {
  if (allowsUnattendedCheckout(tier as LicenseTierId)) return;
  throw new HTTPException(400, {
    message: `Enterprise plans require a sales conversation. Contact sales at ${ENTERPRISE_SALES_HREF}`,
  });
}
