/**
 * Canonical and OG image URLs for revealui.com routes. Shared by the live
 * head hooks and the build-time shell writer so both write the same values.
 */

import { canonicalUrl } from './html-shell';

export const MARKETING_ORIGIN = 'https://revealui.com';

export function marketingCanonical(routePath: string): string {
  return canonicalUrl(MARKETING_ORIGIN, routePath);
}

/** OG image for a subpage. Home keeps the static og-card.png from index.html. */
export function marketingOgImage(title: string, description: string): string {
  return `https://api.revealui.com/api/og?title=${encodeURIComponent(title)}&description=${encodeURIComponent(description)}`;
}
