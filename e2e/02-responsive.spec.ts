import { expect, test } from '@playwright/test';

for (const width of [375, 768, 1440]) {
  test(`no horizontal overflow and a reachable Review button at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/');
    const review = page.getByRole('button', { name: 'Review storm' });
    await expect(review).toBeVisible();
    // Evaluated in the browser; the Node-side tsconfig has no DOM lib.
    const overflow = Number(await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth'));
    expect(overflow).toBeLessThanOrEqual(1);
    const box = await review.boundingBox();
    expect(box && box.height).toBeGreaterThanOrEqual(32);
  });
}
