// Public products page: RevealUI licenses only.
// Honest live catalog: Free / Pro $49/mo · $470/yr / Max $99/mo · $950/yr /
// Owner Edition $1,900 one-time (+ $380/yr renewal) / Enterprise inquire. RevVault is encrypted secret management inside Pro,
// not a separate SKU. RevForge, RevKit, and RevDev are not for sale on
// this site.

import { METRICS, SITE } from './site';
import type { Cta } from './types';

export const PRODUCTS_PAGE_HERO = {
  h1: 'RevealUI licenses',
  subtitle:
    'Choose a license for your self-hosted AI agent runtime. Compare Free, Pro, Max, Owner Edition and Enterprise.',
} as const;

export type ProductStatus = 'Beta' | 'Alpha' | 'GA' | 'Planned';

export interface FlagshipFact {
  readonly stat: string;
  readonly label: string;
}

export interface FlagshipProduct {
  readonly slug: string;
  readonly name: string;
  readonly eyebrow: string;
  readonly status: ProductStatus;
  readonly version: string;
  /** Price/availability transparency surfaced on the card (PDP-framework "test-first" win). */
  readonly priceLabel: string;
  readonly tagline: string;
  readonly body: string;
  readonly iconPath: string;
  readonly facts: readonly FlagshipFact[];
  readonly ctas: {
    readonly docs: Cta;
    readonly pricing: Cta;
    readonly repo: Cta;
  };
}

// Flagship — featured full-width treatment with brand emerald accent.
export const PRODUCTS_FLAGSHIP: FlagshipProduct = {
  slug: 'revealui',
  name: 'RevealUI',
  eyebrow: 'FLAGSHIP',
  status: 'Beta',
  version: 'v0.4.0',
  priceLabel: 'Free to self-host · Pro tier optional',
  tagline: 'The self-hosted business runtime',
  body: 'People, content, offers, payments, and agents in one runtime your team and your agents share. Licensed as Free, Pro, Max, Owner Edition, or Enterprise inquire.',
  iconPath: 'M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5',
  facts: [
    { stat: String(METRICS.packages), label: 'packages' },
    { stat: String(METRICS.dbTables), label: 'DB tables' },
    { stat: String(METRICS.mcpServers), label: 'MCP servers' },
    { stat: String(METRICS.testFiles), label: 'test files' },
  ],
  ctas: {
    docs: { label: 'Read the docs', href: SITE.urls.docs },
    pricing: { label: 'View pricing', href: '/pricing' },
    repo: { label: 'GitHub →', href: SITE.urls.repo, external: true },
  },
} as const;

export interface StatItem {
  readonly stat: string;
  readonly label: string;
}

export const PRODUCTS_STATS_SECTION = {
  heading: 'Inspect what you will build on.',
  body: 'Read the source, tests, and release history before you choose.',
  items: [
    { stat: String(METRICS.packages), label: 'workspace packages' },
    { stat: String(METRICS.dbTables), label: 'database tables' },
    { stat: String(METRICS.testFiles), label: 'test files' },
    { stat: String(METRICS.mcpServers), label: 'first-party integrations' },
  ] as readonly StatItem[],
} as const;

export const PRODUCTS_CTA_SECTION = {
  heading: 'Start with the runtime',
  body: 'Create an app locally and follow the setup guide for your chosen template.',
  cliSnippet: 'npx create-revealui@latest my-app',
  cta: {
    docs: { label: 'Read the Docs', href: SITE.urls.docs } satisfies Cta,
    pricing: { label: 'View Pricing', href: '/pricing' } satisfies Cta,
  },
} as const;
