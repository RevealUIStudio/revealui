import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mfa = vi.hoisted(() => ({
  enabled: true,
  setup: vi.fn(),
  verifySetup: vi.fn(),
  apiFetch: vi.fn(),
}));

vi.mock('@/lib/utils/csrf', () => ({ apiFetch: mfa.apiFetch }));

vi.mock('@revealui/auth/react', () => ({
  useMFASetup: () => ({
    setup: mfa.setup,
    verifySetup: mfa.verifySetup,
    isLoading: false,
    error: null,
  }),
  usePasskeyRegister: () => ({
    register: vi.fn(),
    isLoading: false,
    error: null,
    supported: true,
  }),
}));

import SecuritySettingsPage from '../../app/(backend)/settings/security/page';

type Endpoint = 'mfa' | 'passkeys' | 'sessions';
type Mode = 'ok' | 'http' | 'network' | 'malformed';

const MFA_ERROR = 'Could not load two-factor authentication settings.';
const PASSKEY_ERROR = 'Could not load your passkeys.';
const SESSION_ERROR = 'Could not load your active sessions.';

let modes: Record<Endpoint, Mode>;
let sessions: unknown[];

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  const endpoint: Endpoint | null =
    url === '/api/auth/mfa/status'
      ? 'mfa'
      : url === '/api/auth/passkey/list'
        ? 'passkeys'
        : url === '/api/auth/sessions'
          ? 'sessions'
          : null;
  if (!endpoint) throw new Error(`Unexpected request: ${url}`);
  const mode = modes[endpoint];
  if (mode === 'network') throw new Error('Network unavailable');
  if (mode === 'http') return new Response('{}', { status: 500 });
  if (mode === 'malformed') return Response.json(null);
  if (endpoint === 'mfa') return Response.json({ enabled: mfa.enabled, backupCodesRemaining: 5 });
  if (endpoint === 'passkeys') {
    return Response.json({
      passkeys: [
        {
          id: 'pk-1',
          deviceName: 'Laptop key',
          lastUsedAt: null,
          createdAt: '2026-12-01T00:00:00Z',
        },
      ],
    });
  }
  return Response.json({ currentSessionId: 's-1', sessions });
});

function calls(url: string) {
  return fetchMock.mock.calls.filter(([input]) => String(input) === url).length;
}

beforeEach(() => {
  modes = { mfa: 'ok', passkeys: 'ok', sessions: 'ok' };
  mfa.enabled = true;
  mfa.setup.mockReset().mockResolvedValue({
    uri: 'otpauth://totp/test',
    backupCodes: ['setup-code'],
  });
  mfa.verifySetup.mockReset().mockImplementation(async () => {
    mfa.enabled = true;
    modes.mfa = 'http';
    return true;
  });
  mfa.apiFetch.mockReset().mockImplementation(async (url: string) => {
    if (url === '/api/auth/mfa/disable') {
      mfa.enabled = false;
      modes.mfa = 'http';
      return Response.json({ success: true });
    }
    if (url === '/api/auth/mfa/regenerate') {
      modes.mfa = 'http';
      return Response.json({ success: true, backupCodes: ['new-code'] });
    }
    throw new Error(`Unexpected mutation: ${url}`);
  });
  sessions = [];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Security settings load errors', () => {
  it('keeps successful empty and normal states without errors', async () => {
    render(<SecuritySettingsPage />);
    expect(await screen.findByRole('button', { name: 'Disable 2FA' })).toBeInTheDocument();
    expect(screen.getByText('1 of 10 passkeys')).toBeInTheDocument();
    expect(screen.getByText('No other sessions found.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each<Mode>([
    'http',
    'network',
    'malformed',
  ])('shows a separate error for every section on %s failure', async (mode) => {
    modes = { mfa: mode, passkeys: mode, sessions: mode };
    render(<SecuritySettingsPage />);
    expect(await screen.findByText(MFA_ERROR)).toBeInTheDocument();
    expect(screen.getByText(PASSKEY_ERROR)).toBeInTheDocument();
    expect(screen.getByText(SESSION_ERROR)).toBeInTheDocument();
    expect(screen.getAllByRole('alert')).toHaveLength(3);
    expect(screen.queryByText(/of 10 passkeys/)).not.toBeInTheDocument();
    expect(screen.queryByText('No other sessions found.')).not.toBeInTheDocument();
    expect(screen.queryByText(/2FA not enabled/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add passkey/ })).toBeDisabled();
  });

  it('retries only the failed two-factor section', async () => {
    modes.mfa = 'http';
    render(<SecuritySettingsPage />);
    await screen.findByText(MFA_ERROR);
    expect(screen.getByText('Laptop key')).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: 'Retry loading two-factor authentication settings' }),
    );
    await waitFor(() => expect(calls('/api/auth/mfa/status')).toBe(2));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Retry loading two-factor authentication settings' }),
      ).toBeEnabled(),
    );
    expect(screen.getByText(MFA_ERROR)).toBeInTheDocument();

    modes.mfa = 'ok';
    fireEvent.click(
      screen.getByRole('button', { name: 'Retry loading two-factor authentication settings' }),
    );
    expect(await screen.findByRole('button', { name: 'Disable 2FA' })).toBeInTheDocument();
    expect(screen.queryByText(MFA_ERROR)).not.toBeInTheDocument();
    expect(calls('/api/auth/passkey/list')).toBe(1);
    expect(calls('/api/auth/sessions')).toBe(1);
  });

  it('retries passkeys and labels the rename field', async () => {
    modes.passkeys = 'network';
    render(<SecuritySettingsPage />);
    await screen.findByText(PASSKEY_ERROR);
    expect(screen.getByRole('button', { name: 'Disable 2FA' })).toBeInTheDocument();

    modes.passkeys = 'ok';
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading passkeys' }));
    expect(await screen.findByText('Laptop key')).toBeInTheDocument();
    expect(screen.queryByText(PASSKEY_ERROR)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add passkey/ })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(screen.getByRole('textbox', { name: 'Passkey name' })).toHaveValue('Laptop key');
  });

  it('retries sessions', async () => {
    modes.sessions = 'http';
    render(<SecuritySettingsPage />);
    await screen.findByText(SESSION_ERROR);

    modes.sessions = 'ok';
    sessions = [
      {
        id: 's-1',
        userAgent: null,
        ipAddress: null,
        lastActivityAt: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        isCurrent: true,
      },
    ];
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading active sessions' }));
    expect(await screen.findByText('Current')).toBeInTheDocument();
    expect(screen.queryByText(SESSION_ERROR)).not.toBeInTheDocument();
    expect(calls('/api/auth/mfa/status')).toBe(1);
    expect(calls('/api/auth/passkey/list')).toBe(1);
  });
});

describe('Security settings refresh after a two-factor action', () => {
  async function expectHiddenThenRetry(expectedAction: string) {
    const error = await screen.findByText(MFA_ERROR);
    const section = screen.getByRole('heading', {
      name: 'Two-Factor Authentication',
    }).parentElement?.parentElement as HTMLElement;
    expect(section).toContainElement(error);
    const buttons = within(section).getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName('Retry loading two-factor authentication settings');
    expect(within(section).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(section).queryByText('Enabled')).not.toBeInTheDocument();
    expect(within(section).queryByText('Not configured')).not.toBeInTheDocument();

    fireEvent.click(
      within(section).getByRole('button', {
        name: 'Retry loading two-factor authentication settings',
      }),
    );
    await waitFor(() => expect(calls('/api/auth/mfa/status')).toBe(3));
    await waitFor(() =>
      expect(
        within(section).getByRole('button', {
          name: 'Retry loading two-factor authentication settings',
        }),
      ).toBeEnabled(),
    );
    expect(within(section).getAllByRole('button')).toHaveLength(1);

    modes.mfa = 'ok';
    fireEvent.click(
      within(section).getByRole('button', {
        name: 'Retry loading two-factor authentication settings',
      }),
    );
    expect(
      await within(section).findByRole('button', { name: expectedAction }),
    ).toBeInTheDocument();
    expect(screen.queryByText(MFA_ERROR)).not.toBeInTheDocument();
  }

  it('hides two-factor controls when the refresh fails after enabling two-factor authentication', async () => {
    mfa.enabled = false;
    render(<SecuritySettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Enable 2FA' }));
    fireEvent.change(await screen.findByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await expectHiddenThenRetry('Disable 2FA');
    expect(screen.queryByRole('button', { name: 'Enable 2FA' })).not.toBeInTheDocument();
  });

  it('hides two-factor controls when the refresh fails after disabling two-factor authentication', async () => {
    render(<SecuritySettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disable 2FA' }));
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'test-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await expectHiddenThenRetry('Enable 2FA');
    expect(screen.queryByRole('button', { name: 'Disable 2FA' })).not.toBeInTheDocument();
  });

  it('hides two-factor controls when the refresh fails after regenerating backup codes', async () => {
    render(<SecuritySettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate backup codes' }));
    await expectHiddenThenRetry('Disable 2FA');
    expect(screen.getByText('new-code')).toBeInTheDocument();
  });
});
