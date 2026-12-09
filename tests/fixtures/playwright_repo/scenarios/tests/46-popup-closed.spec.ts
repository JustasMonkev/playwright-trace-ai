import { test, expect } from '@playwright/test';
test('help opens the shortcut sheet', async ({ page }) => {
  await page.goto('/docs');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Open help' }).click();
  const popup = await popupPromise;
  await expect(popup.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();
});
