import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOME_HERO } from '../../content/home';
import { NOT_FOUND } from '../../content/not-found';
import { NOTICE_ROUTE_META, ROUTE_META } from '../../content/route-meta';
import {
  applyHtmlShell,
  canonicalUrl,
  extractLocs,
  readCanonicalHref,
  readMetaContent,
  readRobots,
  readTitle,
} from '../html-shell';
import { marketingCanonical } from '../marketing-head';
import {
  assertMarketingSitemapShells,
  MARKETING_NOT_FOUND_HEAD,
  marketingShellPlan,
  redirectedExactPaths,
} from '../write-marketing-shells.server';

const indexHtml = readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
const vercelJson = readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8');
const sitemap = extractLocs(
  readFileSync(path.resolve(process.cwd(), 'public/sitemap.xml'), 'utf8'),
);

describe('marketing route shells', () => {
  const shells = marketingShellPlan();

  it('plans one shell per route-meta entry, /support-terms included, and none for home', () => {
    const planned = shells.map((shell) => shell.path).sort();
    expect(planned).toEqual([...Object.keys(ROUTE_META), ...Object.keys(NOTICE_ROUTE_META)].sort());
    expect(planned).toContain('/support-terms');
    expect(planned).not.toContain('/');
  });

  it('gives every sitemap URL a shell, a redirect, or the home shell', () => {
    expect(() =>
      assertMarketingSitemapShells(sitemap, shells, redirectedExactPaths(vercelJson)),
    ).not.toThrow();
    expect(() =>
      assertMarketingSitemapShells(['https://revealui.com/nowhere'], shells, new Set()),
    ).toThrow(/no HTML shell/);
  });

  it('writes self-referencing heads from route-meta into the /pricing shell', () => {
    const pricing = shells.find((shell) => shell.path === '/pricing');
    if (!pricing) {
      throw new Error('pricing shell missing');
    }
    const html = applyHtmlShell(indexHtml, pricing.head);
    expect(readTitle(html)).toBe(ROUTE_META['/pricing'].title);
    expect(readMetaContent(html, 'name', 'description')).toBe(ROUTE_META['/pricing'].description);
    expect(readCanonicalHref(html)).toBe('https://revealui.com/pricing');
    expect(readMetaContent(html, 'property', 'og:url')).toBe('https://revealui.com/pricing');
    expect(readMetaContent(html, 'property', 'og:title')).toBe(ROUTE_META['/pricing'].title);
    expect(readMetaContent(html, 'name', 'twitter:title')).toBe(ROUTE_META['/pricing'].title);
    expect(readMetaContent(html, 'property', 'og:description')).toBe(
      ROUTE_META['/pricing'].description,
    );
  });

  it('leaves the locked home head alone: home is index.html as built', () => {
    expect(readTitle(indexHtml)).toBe(HOME_HERO.seo.title);
    expect(readMetaContent(indexHtml, 'property', 'og:title')).toBe(HOME_HERO.seo.ogTitle);
    expect(readMetaContent(indexHtml, 'property', 'og:description')).toBe(
      HOME_HERO.seo.ogDescription,
    );
    expect(readCanonicalHref(indexHtml)).toBe(marketingCanonical('/'));
  });

  it('serves the 404 shell with noindex and no canonical', () => {
    const html = applyHtmlShell(indexHtml, MARKETING_NOT_FOUND_HEAD);
    expect(readTitle(html)).toBe('404 | RevealUI');
    expect(readMetaContent(html, 'name', 'description')).toBe(NOT_FOUND.body);
    expect(readCanonicalHref(html)).toBeNull();
    expect(readMetaContent(html, 'property', 'og:url')).toBeNull();
    expect(readRobots(html)).toBe('noindex');
  });

  it('normalizes canonicals: bare origin for home, no trailing slash, no query', () => {
    expect(canonicalUrl('https://revealui.com', '/')).toBe('https://revealui.com');
    expect(canonicalUrl('https://revealui.com', '/pricing/')).toBe('https://revealui.com/pricing');
    expect(canonicalUrl('https://revealui.com', '/pricing?plan=pro#faq')).toBe(
      'https://revealui.com/pricing',
    );
  });

  it('keeps head copy free of dashes, retired wording, and prices', () => {
    const all = JSON.stringify([ROUTE_META, NOTICE_ROUTE_META]);
    expect(all).not.toMatch(/[\u2013\u2014]|perpetual|\$\d/i);
  });
});
