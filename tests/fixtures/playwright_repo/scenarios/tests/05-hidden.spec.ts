import { test } from '@playwright/test';
test('saves settings', async ({ page }) => {
  await page.goto('/hidden');
  await page.locator('#save').click();
});
