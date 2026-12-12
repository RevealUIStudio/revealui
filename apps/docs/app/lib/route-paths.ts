/**
 * Client-safe docs route, canonical, and title helpers. The live head
 * manager (head.ts) and the build-time shell writer
 * (write-docs-shells.server.ts) both use them, so a crawler's static shell
 * and the live page agree. Filesystem discovery lives in
 * route-catalog.server.ts so the browser bundle does not import node:fs.
 */

import { parseFrontmatter } from '../utils/frontmatter';
import { canonicalUrl } from './html-shell';
import { pathToSlugLookup } from './slug-manifest';

export const DOCS_ORIGIN = 'https://docs.revealui.com';

/** Site title. Mirrors the static <title> in index.html. */
export const DOCS_SITE_TITLE = 'RevealUI Documentation';

export const DOCS_TITLE_SUFFIX = ' · RevealUI Docs';

export interface DocsRouteShell {
  path: string;
  /** Full document title. */
  title: string;
  /** Page description, or '' for the site default from index.html. */
  description: string;
  canonical: string;
}

/** Self-referencing canonical for a docs path (no query, hash, or trailing slash). */
export function docsCanonicalUrl(pathname: string): string {
  return canonicalUrl(DOCS_ORIGIN, pathname);
}

/** "<page> · RevealUI Docs", or the site title for an empty page title. */
export function docsDocumentTitle(pageTitle: string): string {
  const trimmed = pageTitle.trim();
  if (trimmed === '' || trimmed === DOCS_SITE_TITLE) {
    return DOCS_SITE_TITLE;
  }
  if (trimmed.endsWith(DOCS_TITLE_SUFFIX)) {
    return trimmed;
  }
  return `${trimmed}${DOCS_TITLE_SUFFIX}`;
}

/**
 * Live URL for a public markdown file under docs/, or null when the file has
 * no route of its own. Root docs use their manifest slug; API package
 * READMEs live at /api/<package>.
 */
export function routePathForDoc(rel: string): string | null {
  const normalized = rel.split('\\').join('/');
  if (normalized.startsWith('api/') && normalized.endsWith('/README.md')) {
    const rest = normalized.slice('api/'.length, -'/README.md'.length);
    if (rest.length > 0 && !rest.includes('/')) {
      return `/api/${rest}`;
    }
  }
  const slug = pathToSlugLookup(normalized);
  // `/index` is INDEX.md, which the docs home already renders. cleanUrls
  // would serve index.html for /index, so it gets no second shell.
  if (!slug || slug === 'index') {
    return null;
  }
  return `/${slug}`;
}

function firstHeading(body: string): string {
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('# ')) {
      return line.slice(2).trim();
    }
  }
  return '';
}

/**
 * Plain text for a head field: markdown emphasis and code marks dropped,
 * and a spaced en or em dash read as a comma (head copy carries no dashes).
 */
export function headText(value: string): string {
  let out = value.split('**').join('').split('`').join('');
  for (const dash of ['\u2014', '\u2013']) {
    out = out.split(` ${dash} `).join(', ').split(dash).join(', ');
  }
  return out.trim();
}

/**
 * Page head from markdown: frontmatter title, else the first H1, else the
 * fallback. Description is the frontmatter description, or '' so the caller
 * uses the site default.
 */
export function titleFromMarkdown(
  markdown: string,
  fallbackTitle: string,
): { title: string; description: string } {
  const parsed = parseFrontmatter(markdown);
  const fmTitle = typeof parsed.data.title === 'string' ? parsed.data.title.trim() : '';
  const heading = fmTitle === '' ? firstHeading(parsed.body) : fmTitle;
  const fmDescription =
    typeof parsed.data.description === 'string' ? parsed.data.description.trim() : '';
  return {
    title: headText(heading === '' ? fallbackTitle : heading),
    description: headText(fmDescription),
  };
}

export function docsShell(routePath: string, title: string, description: string): DocsRouteShell {
  return {
    path: routePath,
    title,
    description,
    canonical: docsCanonicalUrl(routePath),
  };
}
