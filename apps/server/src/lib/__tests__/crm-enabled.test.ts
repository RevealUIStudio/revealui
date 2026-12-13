import { describe, expect, it } from 'vitest';
import { isCrmEnabled } from '../crm-enabled.js';

describe('isCrmEnabled', () => {
  it('is on only for the exact string true', () => {
    expect(isCrmEnabled({ REVEALUI_CRM_ENABLED: 'true' })).toBe(true);
    expect(isCrmEnabled({ REVEALUI_CRM_ENABLED: '1' })).toBe(false);
    expect(isCrmEnabled({ REVEALUI_CRM_ENABLED: 'TRUE' })).toBe(false);
    expect(isCrmEnabled({ REVEALUI_CRM_ENABLED: '' })).toBe(false);
    expect(isCrmEnabled({})).toBe(false);
  });
});
