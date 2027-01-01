/**
 * Team seats are unlimited on every plan.
 * The compatibility helper remains for existing membership callers.
 */

export interface SeatLimitReachedDetails {
  accountId: string;
  current: number;
  max: number;
}

/** Legacy error shape retained for existing API error handlers. */
export class SeatLimitReachedError extends Error {
  readonly code = 'seat_limit_reached' as const;
  readonly accountId: string;
  readonly current: number;
  readonly max: number;

  constructor(details: SeatLimitReachedDetails) {
    super(
      `Seat limit reached for account ${details.accountId} (${details.current}/${details.max}). Upgrade the tier to add more members.`,
    );
    this.name = 'SeatLimitReachedError';
    this.accountId = details.accountId;
    this.current = details.current;
    this.max = details.max;
  }
}

/** Team seats are unlimited; any legacy cap passed by a caller is ignored. */
export async function assertSeatAvailable(
  _db: unknown,
  _accountId: string,
  _maxUsers: number | null | undefined,
): Promise<void> {
  // Team seats are unlimited on every plan. Retain the signature for callers
  // and ignore any legacy cap they pass.
}
