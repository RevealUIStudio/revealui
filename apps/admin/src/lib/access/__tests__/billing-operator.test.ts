import { afterEach, describe, expect, it } from 'vitest';
import { canOpenRefundsPage, canOpenRevenuePage } from '../billing-operator';

const saved = process.env.REVEALUI_DEPLOYMENT_MODE;

const customerAdmin = { role: 'admin', emailVerified: true, _json: {} };
const owner = { role: 'owner', emailVerified: true };
const operator = { role: 'viewer', emailVerified: true, _json: { roles: ['super-admin'] } };

afterEach(() => {
  if (saved === undefined) {
    delete process.env.REVEALUI_DEPLOYMENT_MODE;
  } else {
    process.env.REVEALUI_DEPLOYMENT_MODE = saved;
  }
});

describe('canOpenRefundsPage', () => {
  it('denies hosted customer admins and owners, allows the operator', () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'hosted';
    expect(canOpenRefundsPage(customerAdmin)).toBe(false);
    expect(canOpenRefundsPage(owner)).toBe(false);
    expect(canOpenRefundsPage(operator)).toBe(true);
  });

  it('allows the Forge install owner and admins', () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
    expect(canOpenRefundsPage(customerAdmin)).toBe(true);
    expect(canOpenRefundsPage(owner)).toBe(true);
    expect(canOpenRefundsPage({ role: 'editor' })).toBe(false);
  });

  it('denies signed-out visitors', () => {
    expect(canOpenRefundsPage(null)).toBe(false);
  });
});

describe('canOpenRevenuePage', () => {
  it.each(['hosted', undefined])('allows only the verified operator when mode is %s', (mode) => {
    if (mode === undefined) {
      delete process.env.REVEALUI_DEPLOYMENT_MODE;
    } else {
      process.env.REVEALUI_DEPLOYMENT_MODE = mode;
    }
    expect(canOpenRevenuePage(customerAdmin)).toBe(false);
    expect(canOpenRevenuePage(owner)).toBe(false);
    expect(canOpenRevenuePage(operator)).toBe(true);
    expect(canOpenRevenuePage({ ...operator, emailVerified: false })).toBe(false);
    expect(canOpenRevenuePage(null)).toBe(false);
  });

  it('allows the Forge install owner and admins', () => {
    process.env.REVEALUI_DEPLOYMENT_MODE = 'forge';
    expect(canOpenRevenuePage(customerAdmin)).toBe(true);
    expect(canOpenRevenuePage(owner)).toBe(true);
    expect(canOpenRevenuePage(operator)).toBe(true);
    expect(canOpenRevenuePage({ role: 'editor' })).toBe(false);
    expect(canOpenRevenuePage(null)).toBe(false);
  });
});
