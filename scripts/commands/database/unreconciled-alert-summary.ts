/**
 * Aggregate summary for the weekly reconciliation alert.
 *
 * This module turns unresolved rows into counts, known event types, and age
 * buckets. It does not return per-row data.
 */

export interface UnreconciledSourceRow {
  event_type?: string | null;
  eventType?: string | null;
  created_at?: string | Date | null;
  createdAt?: string | Date | null;
}

export interface UnreconciledAlertSummary {
  count: number;
  byEventType: Record<string, number>;
  byAge: Record<string, number>;
}

// Keep in sync with packages/contracts/src/stripe-webhook-events.ts and the
// synthetic event types written by the webhook handler and reconciliation crons.
export const KNOWN_EVENT_TYPES = [
  'checkout.session.completed',
  'customer.deleted',
  'customer.updated',
  'customer.subscription.created',
  'customer.subscription.deleted',
  'customer.subscription.trial_will_end',
  'customer.subscription.updated',
  'invoice.payment_action_required',
  'invoice.payment_failed',
  'invoice.payment_succeeded',
  'payment_intent.payment_failed',
  'payment_intent.requires_action',
  'charge.dispute.closed',
  'charge.dispute.created',
  'charge.refunded',
  // Synthetic reconciliation events (cron-orphan, cron-sub-orphan,
  // cron-entitlement-drift, and entitlement-unresolved-tier records).
  'customer.orphaned',
  'subscription.unsynced',
  'entitlement.drift',
  'entitlement.unresolved-tier',
] as const;

const KNOWN_EVENT_TYPE_SET = new Set<string>(KNOWN_EVENT_TYPES);

const AGE_ORDER = [
  'under 1 day',
  '1 to 7 days',
  '8 to 30 days',
  'over 30 days',
  'unknown',
] as const;

export function safeEventType(value: unknown): string {
  return typeof value === 'string' && KNOWN_EVENT_TYPE_SET.has(value) ? value : 'other';
}

const SAFE_ERROR_CODES = new Set([
  // PostgreSQL SQLSTATE
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '22000',
  '22P02',
  '25006',
  '28000',
  '28P01',
  '3D000',
  '40001',
  '40P01',
  '42501',
  '42703',
  '42P01',
  '53300',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  '58000',
  '58030',
  'XX000',
  // Network and connection errors
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
]);

export function safeErrorCode(err: unknown): string {
  try {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code: unknown }).code;
      if (typeof code === 'string' && SAFE_ERROR_CODES.has(code)) return code;
    }
  } catch {
    // Fall through to the generic code.
  }
  return 'UNKNOWN';
}

function rowEventType(row: UnreconciledSourceRow): string {
  return safeEventType(row.event_type ?? row.eventType ?? null);
}

function rowCreatedAt(row: UnreconciledSourceRow): Date | null {
  const value = row.created_at ?? row.createdAt ?? null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function ageBucket(createdAt: Date | null, now: Date): string {
  if (!createdAt) return 'unknown';
  const ageMs = now.getTime() - createdAt.getTime();
  if (ageMs < 0) return 'under 1 day';
  const day = 24 * 60 * 60 * 1000;
  if (ageMs < day) return 'under 1 day';
  if (ageMs < 7 * day) return '1 to 7 days';
  if (ageMs < 30 * day) return '8 to 30 days';
  return 'over 30 days';
}

function increment(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

export function summarizeUnreconciledRows(
  rows: UnreconciledSourceRow[],
  now: Date = new Date(),
): UnreconciledAlertSummary {
  const byEventType: Record<string, number> = {};
  const byAge: Record<string, number> = {};
  for (const row of rows) {
    increment(byEventType, rowEventType(row));
    increment(byAge, ageBucket(rowCreatedAt(row), now));
  }
  return {
    count: rows.length,
    byEventType,
    byAge,
  };
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(Math.floor(value)) && value >= 0
    ? Math.floor(value)
    : 0;
}

function asCountMap(value: unknown, kind: 'event' | 'age'): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) continue;
    if (kind === 'event') {
      increment(out, safeEventType(key), safeCount(count));
    } else if ((AGE_ORDER as readonly string[]).includes(key)) {
      increment(out, key, safeCount(count));
    }
  }
  return out;
}

/**
 * Accept either raw query rows or an already summarized payload.
 * Only aggregate fields are copied into the result.
 */
export function summaryFromPayload(
  payload: unknown,
  now: Date = new Date(),
): UnreconciledAlertSummary {
  if (!payload || typeof payload !== 'object') {
    return { count: 0, byEventType: {}, byAge: {} };
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.rows)) {
    const rows = record.rows.filter(
      (row): row is UnreconciledSourceRow => !!row && typeof row === 'object',
    );
    return summarizeUnreconciledRows(rows, now);
  }
  return {
    count: safeCount(record.count),
    byEventType: asCountMap(record.byEventType, 'event'),
    byAge: asCountMap(record.byAge, 'age'),
  };
}

function formatCounts(map: Record<string, number>, order?: readonly string[]): string[] {
  const keys = order ? order.filter((key) => (map[key] ?? 0) > 0) : Object.keys(map).sort();
  if (keys.length === 0) return ['- none'];
  return keys.map((key) => `- ${key}: ${map[key]}`);
}

export function renderUnreconciledIssueBody(
  input: UnreconciledAlertSummary,
  generatedAt: Date = new Date(),
): string {
  // Reapply the allowlists so a directly constructed summary is also filtered.
  const summary = summaryFromPayload({
    count: input.count,
    byEventType: input.byEventType,
    byAge: input.byAge,
  });
  return [
    '## Reconciliation alerts',
    '',
    `**${summary.count}** unresolved reconciliation record(s).`,
    '',
    'This alert lists counts, event types, and age buckets only.',
    '',
    '### By event type',
    ...formatCounts(summary.byEventType),
    '',
    '### By age',
    ...formatCounts(summary.byAge, AGE_ORDER),
    '',
    'See the admin reconciliation table (`unreconciled_webhooks`) for the full records.',
    '',
    '---',
    `_Generated by webhook-reconciliation.yml on ${generatedAt.toISOString().replace(/\.\d{3}Z$/, 'Z')}_`,
    '',
  ].join('\n');
}
