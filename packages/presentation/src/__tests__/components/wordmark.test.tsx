import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RevealUIWordmark } from '../../components/wordmark.js';

describe('RevealUIWordmark', () => {
  it('renders the outlined Dec 5 wordmark for light and dark surfaces', () => {
    const { container } = render(<RevealUIWordmark />);
    expect(container.querySelector('img[src="/brand/revealui-wordmark-light.svg"]')).toBeTruthy();
    expect(container.querySelector('img[src="/brand/revealui-wordmark-dark.svg"]')).toBeTruthy();
    expect(container.querySelector('img[src="/revealui-logo.svg"]')).toBeNull();
    expect(container.querySelector('svg')).toBeNull();
  });

  it('does not inline Circuit-R path data', () => {
    const { container } = render(<RevealUIWordmark />);
    expect(container.innerHTML.includes('M26 50')).toBe(false);
    expect(container.innerHTML.includes('M242,150')).toBe(false);
    expect(container.querySelector('path')).toBeNull();
  });

  it('keeps the accessible name RevealUI without a second visible R', () => {
    const { container } = render(<RevealUIWordmark />);
    expect(container).toHaveTextContent('RevealUI');
    expect(container.querySelector('text')).toBeNull();
    const visible = [...container.querySelectorAll('span')].filter(
      (el) => !el.classList.contains('sr-only') && (el.textContent ?? '').trim().length > 0,
    );
    expect(visible).toHaveLength(0);
  });

  it('keeps the same wordmark when reveal is false', () => {
    const { container } = render(<RevealUIWordmark reveal={false} />);
    expect(container.querySelector('img[src="/brand/revealui-wordmark-light.svg"]')).toBeTruthy();
    expect(container.querySelector('img[src="/brand/revealui-wordmark-dark.svg"]')).toBeTruthy();
    expect(container.querySelector('path')).toBeNull();
    expect(container.innerHTML.includes('invert')).toBe(false);
  });

  it('uses the Studio wordmark when the Studio label is requested', () => {
    const { container } = render(<RevealUIWordmark label="RevealUI Studio" />);
    expect(container).toHaveTextContent('RevealUI Studio');
    expect(
      container.querySelector('img[src="/brand/revealui-studio-wordmark-light.svg"]'),
    ).toBeTruthy();
    expect(
      container.querySelector('img[src="/brand/revealui-studio-wordmark-dark.svg"]'),
    ).toBeTruthy();
    expect(container.querySelector('img[src="/revealui-logo.svg"]')).toBeNull();
  });

  it('merges a custom className onto the outer wrapper', () => {
    const { container } = render(<RevealUIWordmark className="text-4xl" />);
    const wrapper = container.firstElementChild;
    expect(wrapper?.getAttribute('class')).toContain('text-4xl');
  });
});
