/** Self-serve subscription billing interval. Month stays the default. */
export type BillingInterval = 'month' | 'year';

/** Accept only the two catalog intervals. Anything else is ignored. */
export function parseBillingInterval(raw: string | null | undefined): BillingInterval | null {
  if (raw === 'month' || raw === 'year') return raw;
  return null;
}

/** Append `interval` to a same-origin path that already has a query string. */
export function appendBillingInterval(path: string, interval: BillingInterval | null): string {
  if (!interval) return path;
  const joiner = path.includes('?') ? '&' : '?';
  return `${path}${joiner}interval=${interval}`;
}
