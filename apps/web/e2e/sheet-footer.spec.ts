import { expect, test } from '@playwright/test';

/**
 * Two full-width buttons in a sheet footer row must both fit. Each used to take 100% of the
 * row, which pushed the confirming button ("Send challenge", "Accept challenge") off screen.
 */
for (const story of ['mobile-bottom-sheet', 'desktop-modal']) {
  test(`sheet footer buttons stay inside the dialog (${story})`, async ({ page }) => {
    await page.goto(`/iframe.html?id=components-sheet--${story}&viewMode=story&globals=theme:dark`);
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    const buttons = dialog.locator('footer button');
    await expect(buttons).toHaveCount(2);
    for (const button of await buttons.all()) {
      const b = (await button.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(box.x);
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width);
      // The label fits its own button too.
      expect(await button.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  });
}
