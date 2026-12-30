import { useRouter } from '@revealui/router';
import { useEffect, useSyncExternalStore } from 'react';
import { NOT_FOUND } from '../content/not-found';
import { publishDocumentHead } from './document-head';
import { marketingCanonical, marketingOgImage } from './marketing-head';
import { setH1Variant } from './use-audience-head';

function upsertMeta(attr: 'name' | 'property', key: string, value: string): void {
  let el = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (el === null) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', value);
}

function upsertCanonical(href: string): void {
  let el = document.head.querySelector('link[rel="canonical"]');
  if (el === null) {
    el = document.createElement('link');
    el.setAttribute('rel', 'canonical');
    document.head.appendChild(el);
  }
  el.setAttribute('href', href);
}

function removeCanonical(): void {
  document.head.querySelector('link[rel="canonical"]')?.remove();
  document.head.querySelector('meta[property="og:url"]')?.remove();
}

function setRobots(content: string | null): void {
  const existing = document.head.querySelector('meta[name="robots"]');
  if (content === null) {
    existing?.remove();
    return;
  }
  if (existing === null) {
    upsertMeta('name', 'robots', content);
    return;
  }
  existing.setAttribute('content', content);
}

/**
 * Apply the matched route's `meta` to the live document head.
 *
 * Production HTML already carries the same tags: the build writes one shell
 * per route from content/route-meta.ts (lib/write-marketing-shells.server.ts).
 * This hook keeps the head right during client-side navigation. Home (`/`)
 * stays with `useAudienceHead` so the locked home fields, the separate
 * og:title, and the H1 variant label are left alone. The 404 view is noindex
 * and has no canonical.
 */
export function useRouteMetaTitle(): void {
  const router = useRouter();
  const match = useSyncExternalStore(
    (callback) => router.subscribe(callback),
    () => router.getCurrentMatch(),
    () => router.getCurrentMatch(),
  );

  const title = typeof match?.route.meta?.title === 'string' ? match.route.meta.title : null;
  const path = match?.route.path;
  const isNotFound = path === '/*notfound';
  const description = isNotFound
    ? NOT_FOUND.body
    : typeof match?.route.meta?.description === 'string'
      ? match.route.meta.description
      : 'Read RevealUI documentation and current product information.';
  const pathname = typeof window === 'undefined' ? '' : window.location.pathname;

  useEffect(() => {
    if (title === null || path === '/' || path === undefined) {
      return;
    }

    document.title = title;
    setH1Variant(null);
    upsertMeta('name', 'description', description);
    upsertMeta('property', 'og:description', description);
    upsertMeta('name', 'twitter:description', description);
    upsertMeta('property', 'og:title', title);
    upsertMeta('name', 'twitter:title', title);

    if (isNotFound) {
      setRobots('noindex');
      removeCanonical();
      publishDocumentHead();
      return;
    }

    const canonical = marketingCanonical(pathname);
    upsertCanonical(canonical);
    upsertMeta('property', 'og:url', canonical);
    const image = marketingOgImage(title, description);
    upsertMeta('property', 'og:image', image);
    upsertMeta('property', 'og:image:alt', title);
    upsertMeta('name', 'twitter:image', image);
    setRobots(null);
    publishDocumentHead();
  }, [path, pathname, title, description, isNotFound]);
}
