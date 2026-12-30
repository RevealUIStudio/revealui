import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SHOWCASE_INTRO } from '../../components/showcase/copy';
import {
  applyHtmlShell,
  extractLocs,
  readCanonicalHref,
  readMetaContent,
  readRobots,
  readTitle,
} from '../html-shell';
import { collectDocsRouteShells } from '../route-catalog.server';
import { headText, routePathForDoc, titleFromMarkdown } from '../route-paths';
import {
  assertDocsNavShells,
  assertDocsRedirectTargets,
  assertDocsSitemapShells,
  redirectedExactPaths,
} from '../write-docs-shells.server';

const indexHtml = readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
const vercelJson = readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8');

describe('docs route paths', () => {
  it('maps docs files to their live routes', () => {
    expect(routePathForDoc('api/rest-api/README.md')).toBe('/api/rest-api');
    expect(routePathForDoc('api/README.md')).toBe('/api/readme');
    expect(routePathForDoc('guides/README.md')).toBe('/guides/readme');
    expect(routePathForDoc('INDEX.md')).toBeNull();
    expect(routePathForDoc('ADMIN_GUIDE.md')).toBe('/admin-guide');
    expect(routePathForDoc('guides/quick-start.md')).toBe('/guides/quick-start');
  });

  it('reads the head from frontmatter, else the first H1, else the fallback', () => {
    expect(titleFromMarkdown('---\ntitle: A\ndescription: B\n---\n# C', 'F')).toEqual({
      title: 'A',
      description: 'B',
    });
    expect(titleFromMarkdown('# Heading\n\nBody', 'F')).toEqual({
      title: 'Heading',
      description: '',
    });
    expect(titleFromMarkdown('Body only', 'Documentation').title).toBe('Documentation');
  });

  it('keeps head text plain and free of dashes', () => {
    expect(headText('Quick Start \u2014 Page moved')).toBe('Quick Start, Page moved');
    expect(headText('Cache **complete** responses \u2013 any provider')).toBe(
      'Cache complete responses, any provider',
    );
  });
});

describe('docs route shells', () => {
  it('covers the sitemap, the sidebar, and every redirect target', async () => {
    const shells = await collectDocsRouteShells();
    const sitemap = extractLocs(
      readFileSync(path.resolve(process.cwd(), 'public/sitemap.xml'), 'utf8'),
    );
    const redirected = redirectedExactPaths(vercelJson);
    expect(redirected.has('/api')).toBe(true);
    expect(redirected.has('/mcp')).toBe(true);
    expect(() => assertDocsSitemapShells(sitemap, shells, redirected)).not.toThrow();
    expect(() => assertDocsNavShells(shells, redirected)).not.toThrow();
    expect(() => assertDocsRedirectTargets(vercelJson, shells)).not.toThrow();
    expect(() =>
      assertDocsRedirectTargets(
        JSON.stringify({ redirects: [{ source: '/x', destination: '/nowhere' }] }),
        shells,
      ),
    ).toThrow(/points at no page/);

    const rest = shells.find((entry) => entry.path === '/api/rest-api');
    expect(rest?.canonical).toBe('https://docs.revealui.com/api/rest-api');
    expect(shells.find((entry) => entry.path === '/pro/mcp')?.canonical).toBe(
      'https://docs.revealui.com/pro/mcp',
    );
    expect(shells.find((entry) => entry.path === '/index')).toBeUndefined();
    expect(shells.find((entry) => entry.path === '/showcase')?.description).toBe(SHOWCASE_INTRO);
    for (const shell of shells) {
      expect(`${shell.title} ${shell.description}`, shell.path).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('writes self-referencing social tags and a noindex 404 shell', () => {
    const html = applyHtmlShell(indexHtml, {
      title: 'Admin Guide · RevealUI Docs',
      description: 'How to operate the admin.',
      canonical: 'https://docs.revealui.com/admin-guide',
      image: 'https://api.revealui.com/api/og?title=Admin+Guide',
      robots: null,
    });
    expect(readTitle(html)).toBe('Admin Guide · RevealUI Docs');
    expect(readCanonicalHref(html)).toBe('https://docs.revealui.com/admin-guide');
    expect(readMetaContent(html, 'property', 'og:url')).toBe(
      'https://docs.revealui.com/admin-guide',
    );
    expect(readMetaContent(html, 'property', 'og:title')).toBe('Admin Guide · RevealUI Docs');
    expect(readMetaContent(html, 'name', 'twitter:description')).toBe('How to operate the admin.');

    const notFound = applyHtmlShell(indexHtml, {
      title: 'Not Found · RevealUI Docs',
      description: 'This documentation page does not exist.',
      canonical: null,
      robots: 'noindex',
    });
    expect(readCanonicalHref(notFound)).toBeNull();
    expect(readMetaContent(notFound, 'property', 'og:url')).toBeNull();
    expect(readRobots(notFound)).toBe('noindex');
  });
});
