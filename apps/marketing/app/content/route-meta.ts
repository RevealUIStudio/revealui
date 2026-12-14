// Per-route head copy for revealui.com: title and meta description.
//
// One source for two readers: App.tsx registers these as route meta for the
// live head (useRouteMetaTitle), and the build step
// (lib/write-marketing-shells.server.ts) writes the same fields into one
// static HTML shell per route so crawlers and link previews see them without
// running the app.
//
// Strings moved verbatim from App.tsx route meta (the /pricing fields are the
// 2026-12-07 lock). The home route is not here: its head is HOME_HERO.seo in
// ./home.ts, written into index.html. Keep this module free of browser and
// alias imports so the Vite build can load it.

export interface RouteMeta {
  readonly title: string;
  readonly description: string;
}

/** Routes that render a real page and appear in public/sitemap.xml. */
export const ROUTE_META = {
  '/products': {
    title: 'Products | RevealUI',
    description: 'Compare self-hosted RevealUI licenses and supported features.',
  },
  '/pricing': {
    title: 'Pricing | RevealUI Self-Hosted AI Agents',
    description:
      'Compare RevealUI plans for your self-hosted AI agent runtime, from the open core to Owner Edition, licensed for your domain and yours to keep.',
  },
  '/contact': {
    title: 'Contact | RevealUI',
    description: 'Ask about a RevealUI license, product support, or your deployment requirements.',
  },
  '/claims': {
    title: 'Claims and evidence | RevealUI',
    description:
      'Covered marketing statements and their cited evidence, with the limits of our automated checks.',
  },
  '/privacy': {
    title: 'Privacy Policy | RevealUI',
    description:
      'How RevealUI collects and uses personal information, and how to contact us about your rights.',
  },
  '/cookies': {
    title: 'Cookie Policy | RevealUI',
    description: 'The cookies and optional analytics used on revealui.com.',
  },
  '/terms': {
    title: 'Terms of Service | RevealUI',
    description:
      'RevealUI software and subscription terms. Review license and renewal conditions before purchasing.',
  },
  '/security': {
    title: 'Security | RevealUI',
    description:
      'RevealUI security disclosures, reporting contacts, and deployment responsibilities.',
  },
  '/support': {
    title: 'Support | RevealUI',
    description: 'How to get RevealUI product support, published response commitments, and scope.',
  },
  '/support-terms': {
    title: 'Support Terms | RevealUI',
    description:
      'RevealUI support terms: email support response times, who they cover, and the limits of support coverage.',
  },
  '/refund-policy': {
    title: 'Refund Policy | RevealUI',
    description: 'RevealUI product refund conditions and how to request a refund.',
  },
  '/status': {
    title: 'Status | RevealUI',
    description: 'Check current API health endpoint reachability and read the limits of the check.',
  },
  '/templates': {
    title: 'Templates | RevealUI',
    description: 'Supported RevealUI templates and the configuration each starting point needs.',
  },
} as const satisfies Record<string, RouteMeta>;

export type RouteMetaPath = keyof typeof ROUTE_META;

/** Title for on-site notices of removed pages. */
export const MOVED_TITLE = 'Moved | RevealUI';

/**
 * Notice routes that render on this site (no host redirect) and are not
 * sitemap entries. The description is the notice the page shows.
 */
export const NOTICE_ROUTE_META = {
  '/legal/hipaa': {
    title: MOVED_TITLE,
    description:
      'A dedicated current HIPAA guide is not available here. Read our security disclosures and contact us about your deployment requirements.',
  },
  '/legal/subprocessors': {
    title: MOVED_TITLE,
    description:
      'A dedicated current subprocessor registry is not available here. Read our privacy disclosures and contact us for your procurement review.',
  },
} as const satisfies Record<string, RouteMeta>;

/** The 404 view: title from the route table, body line from NOT_FOUND. */
export const NOT_FOUND_TITLE = '404 | RevealUI';
