import { describe, expect, it, vi } from 'vitest';
import { assertSeatAvailable } from '../seat-count-guard.js';

describe('assertSeatAvailable', () => {
  it.each([
    null,
    undefined,
    0,
    3,
    25,
    100,
  ])('allows unlimited team seats regardless of legacy cap %s', async (legacyCap) => {
    const db = { select: vi.fn() };
    await expect(assertSeatAvailable(db, 'acct-x', legacyCap)).resolves.toBeUndefined();
    expect(db.select).not.toHaveBeenCalled();
  });
});
