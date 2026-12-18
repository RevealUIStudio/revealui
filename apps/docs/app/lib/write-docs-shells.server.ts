/**
 * After `vite build`, write one HTML shell per docs route so crawlers and
 * link previews see that route's title, description, canonical, and social
 * tags with a real 200. Unknown paths get `404.html` (noindex, no
 * canonical), which the host serves with a 404 status once the SPA
 * catch-all rewrite is gone.
 *
 * The site title and default description are read from the built
 * index.html, the static default head.ts mirrors, so there is no second copy.
 */

import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyHtmlShell,
  extractLocs,
  readCanonicalHref,
  readMetaContent,
  readRobots,
  readTitle,
  sameUrl,
  shellRelativePath,
} from './html-shell';
import { buildDocNavSections, type NavItem } from './nav';
import { collectDocsRouteShells, type DocsRouteShell } from './route-catalog.server';
import { DOCS_TITLE_SUFFIX, docsDocumentTitle } from './route-paths';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OG_BASE = 'https://api.revealui.com/api/og';

interface VercelRedirect {
  source: string;
  destination: string;
  has?: Array<{ type: string }>;
}

/** Exact-path redirects on this host (host-conditional and pattern rules skipped). */
export function redirectedExactPaths(vercelJson: string): Set<string> {
  const config = JSON.parse(vercelJson) as { redirects?: VercelRedirect[] };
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

/** Same OG image URL the live head manager builds in production (title only). */
export function docsOgImage(pageTitle: string): string {
  return `${OG_BASE}?${new URLSearchParams({ title: pageTitle }).toString()}`;
}

/** Each sitemap URL is a redirect or a shell whose canonical is that URL. */
export function assertDocsSitemapShells(
  locs: string[],
  shells: DocsRouteShell[],
  redirected: Set<string>,
): void {
  for (const loc of locs) {
    const pathname = new URL(loc).pathname;
    if (redirected.has(pathname)) {
      continue;
    }
    const shell = shells.find((entry) => entry.path === pathname);
    if (!shell) {
      throw new Error(`sitemap route ${loc} has no HTML shell`);
    }
    if (!sameUrl(shell.canonical, loc)) {
      throw new Error(`canonical ${shell.canonical} does not equal sitemap ${loc}`);
    }
  }
}

function flatten(items: NavItem[]): string[] {
  return items.flatMap((item) => [item.path, ...flatten(item.children ?? [])]);
}

/** Every static sidebar link must land on a shell or a redirect. */
export function assertDocsNavShells(shells: DocsRouteShell[], redirected: Set<string>): void {
  const paths = new Set(shells.map((shell) => shell.path));
  for (const section of buildDocNavSections([])) {
    for (const link of flatten(section.items)) {
      if (!link.startsWith('/')) {
        continue;
      }
      const pathname = link.split('#')[0]?.split('?')[0] ?? link;
      if (!(paths.has(pathname) || redirected.has(pathname))) {
        throw new Error(`docs nav link ${link} has no HTML shell`);
      }
    }
  }
}

/** Every exact redirect target on this host must be a shell (no redirect to a 404). */
export function assertDocsRedirectTargets(vercelJson: string, shells: DocsRouteShell[]): void {
  const config = JSON.parse(vercelJson) as { redirects?: VercelRedirect[] };
  const paths = new Set(shells.map((shell) => shell.path));
  for (const redirect of config.redirects ?? []) {
    const target = redirect.destination;
    if (!target.startsWith('/') || target.includes(':')) {
      continue;
    }
    if (!paths.has(target)) {
      throw new Error(`docs redirect ${redirect.source} -> ${target} points at no page`);
    }
  }
}

export async function writeDocsShells(outDir: string): Promise<DocsRouteShell[]> {
  const indexHtml = await readFile(path.join(outDir, 'index.html'), 'utf8');
  const siteTitle = readTitle(indexHtml);
  const defaultDescription = readMetaContent(indexHtml, 'name', 'description');
  if (siteTitle === null || defaultDescription === null) {
    throw new Error('built docs index.html is missing its title or description');
  }
  const shells = await collectDocsRouteShells();
  const sitemap = await readFile(path.join(APP_ROOT, 'public/sitemap.xml'), 'utf8');
  const vercel = readFileSync(path.join(APP_ROOT, 'vercel.json'), 'utf8');
  const redirected = redirectedExactPaths(vercel);
  assertDocsSitemapShells(extractLocs(sitemap), shells, redirected);
  assertDocsNavShells(shells, redirected);
  assertDocsRedirectTargets(vercel, shells);

  for (const shell of shells) {
    if (shell.path === '/') {
      // The home shell is the built index.html as is.
      continue;
    }
    const description = shell.description === '' ? defaultDescription : shell.description;
    const imageTitle = shell.title.endsWith(DOCS_TITLE_SUFFIX)
      ? shell.title.slice(0, -DOCS_TITLE_SUFFIX.length)
      : shell.title;
    const html = applyHtmlShell(indexHtml, {
      title: shell.title,
      description,
      canonical: shell.canonical,
      image: docsOgImage(imageTitle),
      robots: null,
    });
    if (readCanonicalHref(html) !== shell.canonical) {
      throw new Error(`shell for ${shell.path} did not take its canonical`);
    }
    const dest = path.join(outDir, shellRelativePath(shell.path));
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, html);
  }

  const notFound = applyHtmlShell(indexHtml, {
    title: docsDocumentTitle('Not Found'),
    description: 'This documentation page does not exist.',
    canonical: null,
    robots: 'noindex',
  });
  if (readCanonicalHref(notFound) !== null) {
    throw new Error('docs 404 shell must not include a canonical');
  }
  if (readRobots(notFound) !== 'noindex') {
    throw new Error('docs 404 shell must be noindex');
  }
  await writeFile(path.join(outDir, '404.html'), notFound);
  return shells;
}
