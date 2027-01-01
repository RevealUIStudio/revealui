import { readFileSync } from 'node:fs';
import path from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RevealUIMark } from '../../components/brand-mark.js';

describe('RevealUIMark', () => {
  it('references the kit master asset and does not inline path data', () => {
    const { container } = render(<RevealUIMark title="RevealUI" />);
    const light = container.querySelector('img[data-circuit-r="light"]');
    const dark = container.querySelector('img[data-circuit-r="dark"]');
    expect(light).toHaveAttribute('src', '/revealui-logo.svg');
    expect(dark).toHaveAttribute('src', '/revealui-logo-dark.svg');
    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelector('path')).toBeNull();
    expect(container.innerHTML.includes('M172,150')).toBe(false);
    expect(container.innerHTML.includes('M219.6,335.1')).toBe(false);
    expect(container.innerHTML.includes('M26 50')).toBe(false);
    expect(container.innerHTML.includes('invert')).toBe(false);
  });

  it('uses the same master when reveal is false', () => {
    const { container } = render(<RevealUIMark reveal={false} title="RevealUI" />);
    expect(container.querySelector('img[src="/revealui-logo.svg"]')).toBeTruthy();
    expect(container.querySelector('img[src="/revealui-logo-dark.svg"]')).toBeTruthy();
    expect(container.querySelector('path')).toBeNull();
    expect(container.innerHTML.includes('invert')).toBe(false);
  });

  it('is decorative when no title is passed', () => {
    const { container } = render(<RevealUIMark />);
    expect(container.querySelector('[aria-hidden="true"]')).toBeTruthy();
    expect(container.querySelector('[role="img"]')).toBeNull();
  });

  it('names the mark when a title is passed', () => {
    const { container } = render(<RevealUIMark title="RevealUI" />);
    const mark = container.querySelector('[role="img"]');
    expect(mark).toHaveAttribute('aria-label', 'RevealUI');
  });
});

describe('RevealUIMark theme variant', () => {
  it.each([
    undefined,
    'RevealUI',
  ])('keeps both variants inside a square wrapper when title is %s', (title) => {
    const { container } = render(<RevealUIMark className="h-16 w-auto shrink-0" title={title} />);
    const wrapper = container.querySelector('span');
    expect(wrapper?.classList.contains('relative')).toBe(true);
    expect(wrapper?.classList.contains('aspect-square')).toBe(true);
    expect(wrapper?.classList.contains('h-16')).toBe(true);
    const images = Array.from(container.querySelectorAll('img[data-circuit-r]'));
    expect(images).toHaveLength(2);
    for (const image of images) {
      for (const cls of ['absolute', 'inset-0', 'h-full', 'w-full', 'object-contain']) {
        expect(image.classList.contains(cls)).toBe(true);
      }
      expect(image.classList.contains('w-auto')).toBe(false);
    }
  });

  it('lets the caller override the default wrapper size', () => {
    const { container, rerender } = render(<RevealUIMark className="size-3.5" />);
    const wrapper = container.querySelector('span');
    expect(wrapper?.classList.contains('size-3.5')).toBe(true);
    expect(wrapper?.classList.contains('h-[1em]')).toBe(false);
    rerender(<RevealUIMark />);
    expect(wrapper?.classList.contains('h-[1em]')).toBe(true);
  });

  it('shows the navy R on light themes and the light R on dark themes via tokens.css', () => {
    const css = readFileSync(path.resolve(process.cwd(), '../tokens/src/tokens.css'), 'utf8');
    const rule = (selector: string): string => {
      const start = css.indexOf(selector);
      expect(start, selector).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf('}', start));
    };
    // Dark-first default: light R.
    expect(rule(':root {\n  --circuit-r-on-light')).toContain('--circuit-r-on-light: none');
    expect(rule(':root {\n  --circuit-r-on-light')).toContain('--circuit-r-on-dark: inline');
    // Explicit light theme: navy R.
    expect(rule('[data-theme="light"] {\n  --circuit-r-on-light')).toContain(
      '--circuit-r-on-light: inline',
    );
    expect(rule('[data-theme="light"] {\n  --circuit-r-on-light')).toContain(
      '--circuit-r-on-dark: none',
    );
    // Explicit dark theme, including nested scopes: light R.
    expect(rule('[data-theme="dark"] {\n  --circuit-r-on-light')).toContain(
      '--circuit-r-on-light: none',
    );
    expect(rule('[data-theme="dark"] {\n  --circuit-r-on-light')).toContain(
      '--circuit-r-on-dark: inline',
    );
    // System light preference only when no explicit theme is set: navy R.
    const media = css.indexOf(
      '@media (prefers-color-scheme: light) {\n  :root:not([data-theme="dark"]):not([data-theme="light"]) {\n    --circuit-r-on-light: inline',
    );
    expect(media).toBeGreaterThan(-1);
    expect(rule('img[data-circuit-r="light"]')).toContain(
      'display: var(--circuit-r-on-light, none)',
    );
    expect(rule('img[data-circuit-r="dark"]')).toContain(
      'display: var(--circuit-r-on-dark, inline)',
    );
  });
});
