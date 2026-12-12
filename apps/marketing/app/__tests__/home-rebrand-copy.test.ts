import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { HOME_HERO, HOME_SECTIONS } from '../content/home';
import { PRODUCTS_PAGE_HERO } from '../content/products';
import { ROUTE_META } from '../content/route-meta';
import { SITE } from '../content/site';
import { setH1Variant, useAudienceHead } from '../lib/use-audience-head';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_HTML = readFileSync(path.join(appRoot, '..', 'index.html'), 'utf8');
const APP_SOURCE = readFileSync(path.join(appRoot, 'App.tsx'), 'utf8');

function meta(attr: 'name' | 'property', key: string): string | null {
  return document.head.querySelector(`meta[${attr}="${key}"]`)?.getAttribute('content') ?? null;
}

describe('home copy lock, 2026-12-07', () => {
  it('uses the locked H1, subline, and short CTAs', () => {
    expect(HOME_HERO.h1).toBe('Take the agents you built to production, on your own domain.');
    expect(HOME_HERO.subtitle.sentence1).toBe(
      'RevealUI is a self-hosted AI agent runtime that runs your agents, content, offers and payments on your own domain.',
    );
    expect(HOME_HERO.subtitle.sentence2).toBe(
      'Agent tool calls and tasks leave receipts you can check, and you keep control of your stack.',
    );
    expect(HOME_HERO.cta.primary).toEqual({ label: 'Get started', href: SITE.urls.signup });
    expect(HOME_HERO.cta.secondary.label).toBe('Work with the Studio');
    expect(HOME_HERO.cta.secondary.href).toBe(SITE.urls.agency);
    expect(SITE.brandTagline).toBe(HOME_HERO.h1);
  });

  it('keeps the unused alternate H1 out of the page', () => {
    const everything = JSON.stringify([HOME_HERO, HOME_SECTIONS, INDEX_HTML]);
    expect(everything).not.toContain('The self-hosted AI agent platform for agencies and builders');
  });

  it('carries the five locked sections in order, with no Studio overflow offer', () => {
    expect(HOME_SECTIONS.map((section) => section.heading)).toEqual([
      'Built for agentic work that has to keep running',
      "Deliver client agents on the client's domain",
      'See what your agents did yesterday',
      'Adapters connect agents to the tools you already use',
      'Run it yourself, or have the Studio set it up',
    ]);
    expect(HOME_SECTIONS.map((section) => section.body)).toEqual([
      'Agent memory on a database you control, and a record of every run.',
      'Each client gets their own domain, accounts and records. You hand over a runbook, not a shared login.',
      'Agent tool calls and tasks leave receipts you can check.',
      'One Adapter covers one tool category, such as calendar, payments or CRM, with a receipt and a runbook for each action.',
      'Self-host any tier. Owner Edition licenses it for your domain, yours to keep.',
    ]);
    const text = HOME_SECTIONS.map((s) => `${s.heading} ${s.body}`).join(' ');
    expect(text).not.toMatch(/capacity|overflow|deadline|\bMCP\b|[\u2013\u2014]/i);
  });

  it('keeps title, meta, and og fields on the locked wording with no price or "free"', () => {
    const { seo } = HOME_HERO;
    expect(seo.title).toBe('Self-Hosted AI Agents in Production | RevealUI');
    expect(seo.description).toBe(
      'A self-hosted AI agent runtime that runs your agents, content, offers and payments on your own domain. For agencies and builders running agents in production.',
    );
    expect(seo.ogTitle).toBe('Take the agents you built to production, on your own domain');
    expect(seo.ogDescription).toBe(
      'RevealUI is a self-hosted AI agent runtime for agencies and builders. Memory, receipts, payments and runbooks, on infrastructure you control.',
    );
    for (const value of Object.values(seo)) {
      expect(value).not.toMatch(/\bfree\b|\$\d|[\u2013\u2014]|\bMCP\b/i);
    }
    expect(seo.title.toLowerCase()).not.toContain('self-hosted ai agent runtime');
    expect(seo.description.toLowerCase()).toContain('self-hosted ai agent runtime');
  });

  it('stamps the same fields into the static HTML shell', () => {
    const { seo } = HOME_HERO;
    expect(INDEX_HTML).toContain(`<title>${seo.title}</title>`);
    expect(INDEX_HTML).toContain(`<meta name="description" content="${seo.description}" />`);
    expect(INDEX_HTML).toContain(`<meta property="og:title" content="${seo.ogTitle}" />`);
    expect(INDEX_HTML).toContain(
      `<meta property="og:description" content="${seo.ogDescription}" />`,
    );
    expect(INDEX_HTML).toContain(
      `<meta name="twitter:description" content="${seo.ogDescription}" />`,
    );
    expect(INDEX_HTML).not.toContain('Build your business on software you can run yourself');
  });

  it('retitles /pricing and the license subtitle', () => {
    expect(APP_SOURCE).toContain("meta: ROUTE_META['/pricing']");
    expect(ROUTE_META['/pricing']).toEqual({
      title: 'Pricing | RevealUI Self-Hosted AI Agents',
      description:
        'Compare RevealUI plans for your self-hosted AI agent runtime, from the open core to Owner Edition, licensed for your domain and yours to keep.',
    });
    expect(PRODUCTS_PAGE_HERO.subtitle).toBe(
      'Choose a license for your self-hosted AI agent runtime. Compare Free, Pro, Max, Owner Edition and Enterprise.',
    );
  });
});

describe('home head hooks', () => {
  beforeEach(() => {
    document.head.innerHTML = [
      '<meta name="description" content="x" />',
      '<meta property="og:title" content="x" />',
      '<meta property="og:description" content="x" />',
      '<meta property="og:image" content="x" />',
      '<meta property="og:image:alt" content="x" />',
      '<meta name="twitter:title" content="x" />',
      '<meta name="twitter:description" content="x" />',
      '<meta name="twitter:image" content="x" />',
      '<link rel="canonical" href="https://revealui.com" />',
      '<meta property="og:url" content="https://revealui.com" />',
    ].join('');
  });

  it('writes the locked home fields and the H1 variant label for the default hero', () => {
    renderHook(() => useAudienceHead('technical'));
    expect(document.title).toBe(HOME_HERO.seo.title);
    expect(meta('name', 'description')).toBe(HOME_HERO.seo.description);
    expect(meta('property', 'og:title')).toBe(HOME_HERO.seo.ogTitle);
    expect(meta('property', 'og:description')).toBe(HOME_HERO.seo.ogDescription);
    expect(meta('name', 'twitter:description')).toBe(HOME_HERO.seo.ogDescription);
    expect(meta('name', 'revealui:h1-variant')).toBe('h1-product-production-20261207');
  });

  it('drops the variant label for the Studio audience and when cleared', () => {
    renderHook(() => useAudienceHead('technical'));
    renderHook(() => useAudienceHead('non-technical'));
    expect(meta('name', 'revealui:h1-variant')).toBeNull();
    setH1Variant('h1-product-production-20261207');
    expect(meta('name', 'revealui:h1-variant')).toBe('h1-product-production-20261207');
    setH1Variant(null);
    expect(meta('name', 'revealui:h1-variant')).toBeNull();
  });
});
