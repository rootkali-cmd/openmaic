import { expect, test } from '@playwright/test';

test('phone whiteboard shell and question bar stay inside the dynamic viewport', async ({
  page,
}) => {
  for (const height of [844, 430]) {
    await page.setViewportSize({ width: 390, height });
    await page.goto('/whiteboard');

    const shell = page.locator('.darsak-shell');
    const composer = page.locator('.wb-input-bar');
    await expect(shell).toBeVisible();
    await expect(composer).toBeVisible();

    const shellBox = (await shell.boundingBox())!;
    const composerBox = (await composer.boundingBox())!;
    expect(shellBox.y).toBe(0);
    expect(shellBox.height).toBeCloseTo(height, 0);
    expect(composerBox.y).toBeGreaterThanOrEqual(0);
    expect(composerBox.y + composerBox.height).toBeLessThanOrEqual(height);
  }
});
