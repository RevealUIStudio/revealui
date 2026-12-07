'use client';

import { Button } from '@revealui/presentation';
import type { BillingInterval } from '@/lib/utils/billing-interval';

/**
 * Monthly stays visible. Yearly is the other self-serve catalog interval.
 * Shown only where a Max plan button is on the page.
 */
export function BillingIntervalToggle({
  value,
  onChange,
}: {
  value: BillingInterval;
  onChange: (next: BillingInterval) => void;
}) {
  return (
    <div className="mb-6 flex justify-center">
      <fieldset className="inline-flex items-center gap-1 rounded-full border-0 bg-muted p-1 text-sm font-medium ring-1 ring-border">
        <legend className="sr-only">Billing interval</legend>
        <Button
          type="button"
          size="sm"
          appearance={value === 'month' ? 'solid' : 'ghost'}
          variant="neutral"
          aria-pressed={value === 'month'}
          onClick={() => onChange('month')}
          className="rounded-full"
        >
          Monthly
        </Button>
        <Button
          type="button"
          size="sm"
          appearance={value === 'year' ? 'solid' : 'ghost'}
          variant="neutral"
          aria-pressed={value === 'year'}
          onClick={() => onChange('year')}
          className="rounded-full"
        >
          Yearly
        </Button>
      </fieldset>
    </div>
  );
}
