/**
 * Docs host routing. Each live route is a prerendered HTML shell (cleanUrls),
 * so unknown paths and missing `.md` / `.mdx` fetches get the host 404
 * instead of index.html with a 200. That rewrite is what painted
 * `<!DOCTYPE html>` as article text. REGEX-CONFIG-BOUNDARY: Vercel `source`
 * patterns are path-to-regexp.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LEGACY_SLUG_ALIASES, SLUG_TO_PATH } from '../../app/lib/slug-manifest';

const vercel = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../vercel.json'), 'utf8'),
) as {
  trailingSlash?: boolean;
  cleanUrls?: boolean;
  rewrites?: Array<{ source: string; destination: string }>;
  redirects?: Array<{ source: string; destination: string; permanent?: boolean }>;
};

const bySource = new Map((vercel.redirects ?? []).map((rule) => [rule.source, rule.destination]));

describe('docs vercel.json routing', () => {
  it('does not rewrite unknown paths or markdown fetches to index.html', () => {
    const rewrites = vercel.rewrites ?? [];
    expect(rewrites.filter((rule) => rule.destination === '/index.html')).toEqual([]);
    expect(rewrites.some((rule) => rule.source.includes('(.*)'))).toBe(false);
  });

  it('retargets dead /reference package slugs, /contact, /api, and /mcp', () => {
    expect(bySource.get('/contact')).toBe('https://revealui.com/contact');
    expect(bySource.get('/reference/ai')).toBe('/ai');
    expect(bySource.get('/reference/auth')).toBe('/auth');
    expect(bySource.get('/reference/db')).toBe('/database');
    expect(bySource.get('/forge')).toBe('/enterprise');
    expect(bySource.get('/api')).toBe('/api/rest-api');
    expect(bySource.get('/mcp')).toBe('/pro/mcp');
    expect(bySource.get('/index.html')).toBe('/');
    expect(bySource.get('/index')).toBe('/');
  });

  it('normalizes trailing slashes and serves extensionless HTML shells', () => {
    expect(vercel.trailingSlash).toBe(false);
    expect(vercel.cleanUrls).toBe(true);
    for (const rule of vercel.redirects ?? []) {
      expect(rule.permanent, rule.source).toBe(true);
    }
  });

  it('sends filename URLs and legacy aliases to the live route', () => {
    const slugByFile = new Map(Object.entries(SLUG_TO_PATH).map(([slug, file]) => [file, slug]));

    function extensionless(file: string): string {
      return file.endsWith('.md') ? file.slice(0, -'.md'.length) : file;
    }

    function livePath(file: string, slug: string): string {
      if (file === 'api/rest-api/README.md') return '/api/rest-api';
      if (file === 'INDEX.md') return '/';
      return `/${slug}`;
    }

    for (const [slug, file] of Object.entries(SLUG_TO_PATH)) {
      const live = livePath(file, slug);
      const raw = `/${extensionless(file)}`;
      if (raw !== live) {
        expect(bySource.get(raw), raw).toBe(live);
      }
      const slugPath = `/${slug}`;
      if (slugPath !== live) {
        expect(bySource.get(slugPath), slugPath).toBe(live);
      }
    }

    for (const [alias, file] of Object.entries(LEGACY_SLUG_ALIASES)) {
      const slug = slugByFile.get(file) ?? '';
      expect(bySource.get(`/${alias}`), alias).toBe(livePath(file, slug));
    }

    expect(bySource.get('/guides')).toBe('/guides/readme');
    expect(bySource.get('/docs')).toBe('/');
    expect(bySource.get('/WHAT_WORKS_TODAY')).toBe('/what-works-today');
    expect(bySource.get('/security/AUDIT_RECEIPTS')).toBe('/security/audit-receipts');
    expect(bySource.get('/vaughn')).toBe('/harness-protocol');
  });
});
