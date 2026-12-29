import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: [
    { id: 'page-1', siteId: 'site-1' },
    { id: 'page-2', siteId: 'site-1' },
  ],
  select: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../../client/index.js', () => ({
  getClient: () => ({
    select: state.select.mockImplementation(() => ({
      from: () => ({ where: async () => state.rows }),
    })),
    update: state.update.mockImplementation(() => ({
      set: () => ({ where: async () => undefined }),
    })),
  }),
}));

import { cleanupStaleTokens } from '../stale-tokens.js';

describe('scheduled pages during cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('leaves scheduled pages unpublished when no plan check is provided', async () => {
    const result = await cleanupStaleTokens({ tables: ['scheduledPages'] });
    expect(result.scheduledPages).toBe(0);
    expect(state.update).not.toHaveBeenCalled();
  });

  it('publishes only pages allowed by the injected plan check', async () => {
    const check = vi.fn(async (page: { id: string }) => page.id === 'page-1');
    const result = await cleanupStaleTokens({
      tables: ['scheduledPages'],
      canPublishScheduledPage: check,
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(result.scheduledPages).toBe(1);
    expect(state.update).toHaveBeenCalledTimes(1);
  });

  it('counts due pages in a dry run without publishing', async () => {
    const result = await cleanupStaleTokens({ dryRun: true, tables: ['scheduledPages'] });
    expect(result.scheduledPages).toBe(2);
    expect(state.update).not.toHaveBeenCalled();
  });
});
