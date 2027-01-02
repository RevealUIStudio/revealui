import type React from 'react';
import { cn } from '../utils/cn.js';

const PRODUCT_WORDMARK = 'RevealUI';

export interface RevealUIWordmarkProps {
  /** Sizing + layout utilities on the outer wrapper. Font size drives the whole lockup. */
  className?: string;
  /** Accepted for existing call sites. Does not swap in a second letterform. */
  reveal?: boolean;
  /**
   * Visible wordmark. Defaults to RevealUI.
   * Pass RevealUI Studio only where the Studio name is required outside top navigation.
   * Top navigation must not write RevealUI Studio beside the Circuit-R.
   */
  label?: string;
}

/**
 * Outlined wordmark. The Dec 5 Circuit-R is the R of RevealUI.
 * Letters are Inter 700 outlines, matching the approved v19A end card.
 * Dark asset: Reveal in #F8FAFD, UI in #EEB300.
 * Light asset: Reveal in #012149, UI in #EEB300.
 * Do not place a separate Circuit-R beside this image.
 * Host apps must copy the wordmark SVGs to /brand/ before this component can load them.
 */
export function RevealUIWordmark({
  className,
  reveal: _reveal = true,
  label = PRODUCT_WORDMARK,
}: RevealUIWordmarkProps): React.JSX.Element {
  const studio = label === 'RevealUI Studio' || label.startsWith('RevealUI Studio');
  const stem = studio ? 'revealui-studio-wordmark' : 'revealui-wordmark';
  return (
    <span className={cn('inline-flex items-center text-2xl', className)}>
      <img
        src={'/brand/' + stem + '-light.svg'}
        alt=""
        data-circuit-r="light" className="block h-[1.15em] w-auto max-w-none"
      />
      <img
        src={'/brand/' + stem + '-dark.svg'}
        alt=""
        data-circuit-r="dark" className="block h-[1.15em] w-auto max-w-none"
      />
      <span className="sr-only">{studio ? 'RevealUI Studio' : 'RevealUI'}</span>
    </span>
  );
}
