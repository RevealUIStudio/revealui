/**
 * Public docs routes that receive an HTML shell at build time. Path rules
 * follow the live router: slug URLs for root docs, /guides/* and /api/*
 * markdown, the Pro pages under public/docs-pro, and the showcase registry.
 *
 * Titles and descriptions come from the pages themselves (frontmatter title,
 * else the first H1; frontmatter description, else the site default in
 * index.html). Showcase lines come from components/showcase/copy.ts, the
 * same text the showcase pages render.
 */

import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { docsSourceDir, walkPublicDocs } from '../../scripts/docs-publish.mjs';
import {
  SHOWCASE_INTRO,
  SHOWCASE_TITLE,
  TOKENS_INTRO,
  TOKENS_TITLE,
} from '../components/showcase/copy';
import {
  DOCS_SITE_TITLE,
  type DocsRouteShell,
  docsDocumentTitle,
  docsShell,
  routePathForDoc,
  titleFromMarkdown,
} from './route-paths';

export type { DocsRouteShell };

const DOCS_APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The same fallback title each live route uses when a page has no title or H1. */
function sectionFallbackTitle(routePath: string): string {
  if (routePath.startsWith('/guides/')) {
    return 'Guides';
  }
  if (routePath.startsWith('/api/')) {
    return 'API Reference';
  }
  return 'Documentation';
}

/** `slug` and `name` pairs from the showcase registry source, in order. */
export function readShowcaseNames(source: string): Array<{ slug: string; name: string }> {
  const entries: Array<{ slug: string; name: string }> = [];
  let slug = '';
  let name = '';
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith("slug: '") && trimmed.endsWith("',")) {
      slug = trimmed.slice("slug: '".length, -2);
    }
    if (trimmed.startsWith("name: '") && trimmed.endsWith("',")) {
      name = trimmed.slice("name: '".length, -2);
    }
    if (slug !== '' && name !== '') {
      entries.push({ slug, name });
      slug = '';
      name = '';
    }
  }
  return entries;
}

async function addProPages(byPath: Map<string, DocsRouteShell>): Promise<void> {
  const root = path.join(DOCS_APP_ROOT, 'public/docs-pro');

  async function walk(dir: string, prefix: string): Promise<void> {
    let entries: Dirent[] = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!entry.name.endsWith('.md')) {
        continue;
      }
      let routePath: string;
      if (rel === 'index.md') {
        routePath = '/pro';
      } else if (rel.endsWith('/index.md')) {
        routePath = `/pro/${rel.slice(0, -'/index.md'.length)}`;
      } else {
        routePath = `/pro/${rel.slice(0, -'.md'.length)}`;
      }
      if (byPath.has(routePath)) {
        continue;
      }
      const content = await readFile(abs, 'utf8');
      const page = titleFromMarkdown(content, 'Pro');
      byPath.set(routePath, docsShell(routePath, docsDocumentTitle(page.title), page.description));
    }
  }

  await walk(root, '');
}

async function addShowcase(byPath: Map<string, DocsRouteShell>): Promise<void> {
  byPath.set(
    '/showcase',
    docsShell('/showcase', docsDocumentTitle(SHOWCASE_TITLE), SHOWCASE_INTRO),
  );
  byPath.set(
    '/showcase/tokens',
    docsShell('/showcase/tokens', docsDocumentTitle(TOKENS_TITLE), TOKENS_INTRO),
  );
  const registry = await readFile(
    path.join(DOCS_APP_ROOT, 'app/components/showcase/registry.ts'),
    'utf8',
  );
  for (const entry of readShowcaseNames(registry)) {
    const routePath = `/showcase/${entry.slug}`;
    byPath.set(routePath, docsShell(routePath, docsDocumentTitle(entry.name), SHOWCASE_INTRO));
  }
}

/** Every docs route that gets a shell. Description '' means the site default. */
export async function collectDocsRouteShells(): Promise<DocsRouteShell[]> {
  const byPath = new Map<string, DocsRouteShell>();
  byPath.set('/', docsShell('/', DOCS_SITE_TITLE, ''));

  const docsSource = docsSourceDir(DOCS_APP_ROOT);
  for await (const doc of walkPublicDocs(docsSource)) {
    const routePath = routePathForDoc(doc.rel);
    if (routePath === null || byPath.has(routePath)) {
      continue;
    }
    const page = titleFromMarkdown(doc.content, sectionFallbackTitle(routePath));
    byPath.set(routePath, docsShell(routePath, docsDocumentTitle(page.title), page.description));
  }

  await addProPages(byPath);
  await addShowcase(byPath);
  return [...byPath.values()];
}
