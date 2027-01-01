import { expect, type Page } from '@playwright/test';

/** Every visible Circuit-R mark must stay inside the wrapper that sizes it. */
export async function expectBrandMarksFit(page: Page): Promise<void> {
  const result = await page.evaluate(async () => {
    const images = Array.from(document.querySelectorAll<HTMLImageElement>('img[data-circuit-r]'));
    await Promise.all(images.map((image) => image.decode().catch(() => undefined)));
    const failures: string[] = [];
    const wrappers = new Set<HTMLElement>();
    for (const image of images) {
      if (image.parentElement) wrappers.add(image.parentElement);
    }
    for (const wrapper of wrappers) {
      const box = wrapper.getBoundingClientRect();
      if (wrapper.getClientRects().length === 0) continue;
      const visible = Array.from(
        wrapper.querySelectorAll<HTMLImageElement>(':scope > img[data-circuit-r]'),
      ).filter((image) => getComputedStyle(image).display !== 'none');
      if (visible.length !== 1) {
        failures.push(`Expected one visible logo variant, found ${visible.length}`);
        continue;
      }
      const image = visible[0].getBoundingClientRect();
      const tolerance = 1;
      if (
        box.width <= 0 ||
        box.height <= 0 ||
        Math.abs(box.width - box.height) > tolerance ||
        image.left < box.left - tolerance ||
        image.top < box.top - tolerance ||
        image.right > box.right + tolerance ||
        image.bottom > box.bottom + tolerance
      ) {
        failures.push(
          wrapper.className +
            ': wrapper ' +
            box.width +
            'x' +
            box.height +
            ', image ' +
            image.width +
            'x' +
            image.height,
        );
      }
    }
    return { checked: wrappers.size, failures };
  });
  expect(result.checked).toBeGreaterThan(0);
  expect(result.failures).toEqual([]);
}
