import { useEffect } from 'react';
import { HOME_HERO } from '../content/home';
import type { Audience } from './audience';
import { publishDocumentHead } from './document-head';
import type { HomeHeroVariant } from './hero-variant';

function setMeta(selector: string, attr: string, value: string): void {
  document.querySelector<HTMLElement>(selector)?.setAttribute(attr, value);
}

/** Restore the home canonical and og:url, which the 404 view removes. */
function restoreHomeCanonical(href: string): void {
  let link = document.head.querySelector('link[rel="canonical"]');
  if (link === null) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  link.setAttribute('href', href);
  let ogUrl = document.head.querySelector('meta[property="og:url"]');
  if (ogUrl === null) {
    ogUrl = document.createElement('meta');
    ogUrl.setAttribute('property', 'og:url');
    document.head.appendChild(ogUrl);
  }
  ogUrl.setAttribute('content', href);
}

/** Analytics hook: the live home H1 label, as a meta tag. Removed when absent. */
export const H1_VARIANT_META_NAME = 'revealui:h1-variant';

export function setH1Variant(value: string | null): void {
  const existing = document.querySelector<HTMLMetaElement>(`meta[name="${H1_VARIANT_META_NAME}"]`);
  if (value === null) {
    existing?.remove();
    return;
  }
  const tag = existing ?? document.createElement('meta');
  tag.setAttribute('name', H1_VARIANT_META_NAME);
  tag.setAttribute('content', value);
  if (!existing) document.head.appendChild(tag);
}

/** Homepage metadata follows the selected hero and restores the home canonical. */
export function useAudienceHead(audience: Audience, hero: HomeHeroVariant = HOME_HERO): void {
  useEffect(() => {
    // The default hero carries the locked SEO fields. ?hero= previews keep the
    // earlier behavior: the title and description follow the selected headline.
    const isDefault = hero === HOME_HERO;
    const title =
      audience === 'technical'
        ? isDefault
          ? HOME_HERO.seo.title
          : `RevealUI | ${hero.h1}`
        : 'RevealUI | Implementation help from RevealUI Studio';
    const description =
      audience === 'technical'
        ? isDefault
          ? HOME_HERO.seo.description
          : `${hero.subtitle.sentence1} ${hero.subtitle.sentence2} ${hero.subtitle.support}`
        : 'Work with RevealUI Studio to review, test, or launch a business flow on your accounts. Implementation engagements are separate from RevealUI licenses.';
    const ogTitle = audience === 'technical' && isDefault ? HOME_HERO.seo.ogTitle : title;
    const ogDescription =
      audience === 'technical' && isDefault ? HOME_HERO.seo.ogDescription : description;
    const image = `https://api.revealui.com/api/og?title=RevealUI&description=${encodeURIComponent(audience === 'technical' ? hero.h1 : description)}`;

    document.title = title;
    setMeta('meta[name="description"]', 'content', description);
    setMeta('meta[property="og:title"]', 'content', ogTitle);
    setMeta('meta[property="og:description"]', 'content', ogDescription);
    setMeta('meta[property="og:image"]', 'content', image);
    setMeta('meta[property="og:image:alt"]', 'content', title);
    setMeta('meta[name="twitter:title"]', 'content', title);
    setMeta('meta[name="twitter:description"]', 'content', ogDescription);
    setH1Variant(audience === 'technical' && isDefault ? HOME_HERO.h1Variant : null);
    setMeta('meta[name="twitter:image"]', 'content', image);
    restoreHomeCanonical('https://revealui.com');
    document.head.querySelector('meta[name="robots"]')?.remove();

    document.documentElement.dataset.audience = audience;
    document.dispatchEvent(
      new CustomEvent('revealui:audience', { detail: { audience }, bubbles: false }),
    );
    publishDocumentHead();
  }, [audience, hero]);
}
