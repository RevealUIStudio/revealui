/**
 * After `vite build`, write one HTML shell per marketing route so crawlers
 * and link previews see that route's title, description, canonical, and
 * social tags with a real 200. Unknown paths get `404.html` (noindex, no
 * canonical), which the host serves with a 404 status once the SPA
 * catch-all rewrite is gone.
 *
 * Head copy comes from content/route-meta.ts (the same table App.tsx
 * registers). The home shell is the built index.html as is, so the locked
 * HOME_HERO.seo title, description, separate og:title and og:description
 * stay exactly as written there.
 */

import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_REDIRECT_CONFIG_FILE } from '../../../../scripts/lib/host-redirect-config.js';
import { NOT_FOUND } from '../content/not-found';
import {
  NOT_FOUND_TITLE,
  NOTICE_ROUTE_META,
  ROUTE_META,
  type RouteMeta,
} from '../content/route-meta';
import {
  applyHtmlShell,
  extractLocs,
  type HtmlShellHead,
  readCanonicalHref,
  readRobots,
  readTitle,
  sameUrl,
  shellRelativePath,
} from './html-shell';
import { marketingCanonical, marketingOgImage } from './marketing-head';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface HostRedirect {
  source: string;
  has?: Array<{ type: string }>;
}

/** Exact-path redirects on this host (host-conditional and pattern rules skipped). */
export function redirectedExactPaths(hostConfigJson: string): Set<string> {
  const config = JSON.parse(hostConfigJson) as { redirects?: HostRedirect[] };
  const paths = new Set<string>();
  for (const redirect of config.redirects ?? []) {
    if ((redirect.has ?? []).some((condition) => condition.type === 'host')) {
      continue;
    }
    if (
      redirect.source.includes(':') ||
      redirect.source.includes('*') ||
      redirect.source.includes('(')
    ) {
      continue;
    }
    paths.add(redirect.source);
  }
  return paths;
}

export interface MarketingShell {
  path: string;
  head: HtmlShellHead;
}

function shellFor(routePath: string, meta: RouteMeta): MarketingShell {
  return {
    path: routePath,
    head: {
      title: meta.title,
      description: meta.description,
      canonical: marketingCanonical(routePath),
      image: marketingOgImage(meta.title, meta.description),
      imageAlt: meta.title,
      robots: null,
    },
  };
}

/** Every non-home shell this build writes. Home is the built index.html. */
export function marketingShellPlan(): MarketingShell[] {
  const listed = Object.entries(ROUTE_META) as Array<[string, RouteMeta]>;
  const notices = Object.entries(NOTICE_ROUTE_META) as Array<[string, RouteMeta]>;
  return [...listed, ...notices].map(([routePath, meta]) => shellFor(routePath, meta));
}

export const MARKETING_NOT_FOUND_HEAD: HtmlShellHead = {
  title: NOT_FOUND_TITLE,
  description: NOT_FOUND.body,
  canonical: null,
  robots: 'noindex',
};

/** Each sitemap URL is home, a redirect, or a shell whose canonical is that URL. */
export function assertMarketingSitemapShells(
  locs: string[],
  shells: MarketingShell[],
  redirected: Set<string>,
): void {
  for (const loc of locs) {
    const pathname = new URL(loc).pathname;
    if (pathname === '/') {
      if (!sameUrl(marketingCanonical('/'), loc)) {
        throw new Error(`home canonical does not equal sitemap ${loc}`);
      }
      continue;
    }
    if (redirected.has(pathname)) {
      continue;
    }
    const shell = shells.find((entry) => entry.path === pathname);
    if (!shell) {
      throw new Error(`sitemap route ${loc} has no HTML shell`);
    }
    if (shell.head.canonical === null || !sameUrl(shell.head.canonical, loc)) {
      throw new Error(`canonical ${shell.head.canonical ?? 'none'} does not equal sitemap ${loc}`);
    }
  }
}

export async function writeMarketingShells(outDir: string): Promise<void> {
  const indexHtml = await readFile(path.join(outDir, 'index.html'), 'utf8');
  if (readCanonicalHref(indexHtml) !== marketingCanonical('/')) {
    throw new Error('built index.html must keep the home canonical');
  }
  const shells = marketingShellPlan();
  const sitemap = await readFile(path.join(APP_ROOT, 'public/sitemap.xml'), 'utf8');
  const hostConfig = readFileSync(path.join(APP_ROOT, HOST_REDIRECT_CONFIG_FILE), 'utf8');
  assertMarketingSitemapShells(extractLocs(sitemap), shells, redirectedExactPaths(hostConfig));

  for (const shell of shells) {
    const html = applyHtmlShell(indexHtml, shell.head);
    if (readCanonicalHref(html) !== shell.head.canonical || readTitle(html) === null) {
      throw new Error(`shell for ${shell.path} did not take its head`);
    }
    const dest = path.join(outDir, shellRelativePath(shell.path));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, html);
  }

  const notFound = applyHtmlShell(indexHtml, MARKETING_NOT_FOUND_HEAD);
  if (readCanonicalHref(notFound) !== null) {
    throw new Error('marketing 404 shell must not include a canonical');
  }
  if (readRobots(notFound) !== 'noindex') {
    throw new Error('marketing 404 shell must be noindex');
  }
  await writeFile(path.join(outDir, '404.html'), notFound);
}
