import type React from 'react';
import { cn } from '../utils/cn.js';

export interface RevealUIMarkProps {
  /** Sizing utilities. The mark is the kit master asset, not a recolored letter. */
  className?: string;
  /**
   * Accepted for existing call sites. The kit master already includes the amber
   * vias, so this does not swap in a second letterform.
   */
  reveal?: boolean;
  /** Accessible name. When omitted the mark is decorative (`aria-hidden`). */
  title?: string;
}

/**
 * Public copies of the kit master in `src/assets/brand/`.
 * `revealui-logo.svg` is the canonical Dec 5 light variant (navy R, light
 * surfaces). `revealui-logo-dark.svg` is the dark variant (light R, dark
 * surfaces). Both are absolutely positioned inside one square box, and the
 * Circuit-R rules in
 * tokens.css show the one that matches the nearest theme.
 * No invert. No inline path data.
 */
const CIRCUIT_R_MASTER_LIGHT_SRC = '/revealui-logo.svg';
const CIRCUIT_R_MASTER_DARK_SRC = '/revealui-logo-dark.svg';

/**
 * The RevealUI logomark. Renders the kit Circuit-R master asset.
 * The theme picks the variant through tokens.css. Size comes from `className` only.
 */
export function RevealUIMark({
  className,
  reveal: _reveal = true,
  title,
}: RevealUIMarkProps): React.JSX.Element {
  const marks = (
    <>
      {/* biome-ignore lint/performance/noImgElement: kit master asset, not a Next image */}
      <img
        src={CIRCUIT_R_MASTER_LIGHT_SRC}
        alt=""
        data-circuit-r="light"
        className="absolute inset-0 block h-full w-full max-w-none object-contain"
      />
      {/* biome-ignore lint/performance/noImgElement: kit master asset, not a Next image */}
      <img
        src={CIRCUIT_R_MASTER_DARK_SRC}
        alt=""
        data-circuit-r="dark"
        className="absolute inset-0 block h-full w-full max-w-none object-contain"
      />
    </>
  );

  if (!title) {
    return (
      <span className={cn('relative inline-grid aspect-square h-[1em]', className)} aria-hidden>
        {marks}
      </span>
    );
  }

  return (
    <span
      className={cn('relative inline-grid aspect-square h-[1em]', className)}
      role="img"
      aria-label={title}
    >
      {marks}
    </span>
  );
}
