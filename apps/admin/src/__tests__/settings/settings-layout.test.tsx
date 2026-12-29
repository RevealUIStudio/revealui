import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// Mock usePathname to return the account page path
const mockPathname = vi.fn(() => '/settings/account');

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => mockPathname(),
  useSearchParams: () => new URLSearchParams(),
}));

// Mock next/link to render a regular anchor
vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import SettingsLayout from '../../app/(backend)/settings/layout';
import { SettingsNav } from '../../app/(backend)/settings/SettingsNav';

describe('SettingsLayout', () => {
  it('renders sidebar with navigation links', () => {
    render(
      <SettingsNav isAdmin={true}>
        <div data-testid="child-content">Page content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    expect(within(sidebar).getByText('Back to Admin')).toBeInTheDocument();
    expect(within(sidebar).getByText('Settings')).toBeInTheDocument();
    expect(within(sidebar).getByText('Account')).toBeInTheDocument();
    expect(within(sidebar).getByText('API Keys')).toBeInTheDocument();
    expect(within(sidebar).getByText('Local AI')).toBeInTheDocument();
  });

  it('renders children in the content area', () => {
    render(
      <SettingsNav isAdmin={true}>
        <div data-testid="child-content">Page content</div>
      </SettingsNav>,
    );

    expect(screen.getByTestId('child-content')).toBeInTheDocument();
  });

  it('links back to admin dashboard', () => {
    render(
      <SettingsNav isAdmin={true}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    const backLink = within(sidebar).getByText('Back to Admin');
    expect(backLink.closest('a')).toHaveAttribute('href', '/');
  });

  it('links Account to /settings/account', () => {
    render(
      <SettingsNav isAdmin={true}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    const accountLink = within(sidebar).getByText('Account');
    expect(accountLink.closest('a')).toHaveAttribute('href', '/settings/account');
  });

  it('links API Keys to /settings/api-keys', () => {
    render(
      <SettingsNav isAdmin={true}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    const apiKeysLink = within(sidebar).getByText('API Keys');
    expect(apiKeysLink.closest('a')).toHaveAttribute('href', '/settings/api-keys');
  });

  it('highlights active Account link', () => {
    mockPathname.mockReturnValue('/settings/account');

    render(
      <SettingsNav isAdmin={true}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    const accountLink = within(sidebar).getByText('Account').closest('a');
    expect(accountLink).toHaveAttribute('aria-current', 'page');
  });

  it('highlights active API Keys link', () => {
    mockPathname.mockReturnValue('/settings/api-keys');

    render(
      <SettingsNav isAdmin={true}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    const apiKeysLink = within(sidebar).getByText('API Keys').closest('a');
    expect(apiKeysLink).toHaveAttribute('aria-current', 'page');

    // Account should NOT be highlighted
    const accountLink = within(sidebar).getByText('Account').closest('a');
    expect(accountLink).not.toHaveAttribute('aria-current', 'page');
  });
});

const mockRole = vi.hoisted(() => ({ value: '' }));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'revealui-role' && mockRole.value ? { name, value: mockRole.value } : undefined,
  }),
}));

describe('SettingsNav for non-admin users', () => {
  it('shows only the personal Account and Security tabs', () => {
    render(
      <SettingsNav isAdmin={false}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    expect(within(sidebar).getByText('Account')).toBeInTheDocument();
    expect(within(sidebar).getByText('Security')).toBeInTheDocument();
    expect(within(sidebar).queryByText('SSO')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('API Keys')).not.toBeInTheDocument();
    expect(within(sidebar).queryByText('Local AI')).not.toBeInTheDocument();
  });

  it('shows every tab to admins', () => {
    render(
      <SettingsNav isAdmin={true}>
        <div>Content</div>
      </SettingsNav>,
    );

    const sidebar = screen.getByRole('complementary');
    for (const label of ['Account', 'Security', 'SSO', 'API Keys', 'Local AI']) {
      expect(within(sidebar).getByText(label)).toBeInTheDocument();
    }
  });
});

describe('SettingsLayout role resolution', () => {
  it('hides workspace tabs when the role cookie is a non-admin role', async () => {
    mockRole.value = 'editor';
    render(await SettingsLayout({ children: <div>Content</div> }));

    const sidebar = screen.getByRole('complementary');
    expect(within(sidebar).getByText('Security')).toBeInTheDocument();
    expect(within(sidebar).queryByText('SSO')).not.toBeInTheDocument();
  });

  it('hides workspace tabs when the role cookie is missing', async () => {
    mockRole.value = '';
    render(await SettingsLayout({ children: <div>Content</div> }));

    const sidebar = screen.getByRole('complementary');
    expect(within(sidebar).queryByText('API Keys')).not.toBeInTheDocument();
  });

  it('shows workspace tabs when the role cookie is admin', async () => {
    mockRole.value = 'admin';
    render(await SettingsLayout({ children: <div>Content</div> }));

    const sidebar = screen.getByRole('complementary');
    expect(within(sidebar).getByText('SSO')).toBeInTheDocument();
    expect(within(sidebar).getByText('Local AI')).toBeInTheDocument();
  });
});
