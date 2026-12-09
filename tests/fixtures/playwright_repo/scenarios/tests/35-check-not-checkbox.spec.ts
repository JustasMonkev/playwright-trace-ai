import { test } from '@playwright/test';
test('accepts terms', async ({ page }) => {
  await page.goto('/form');
  await page.locator('#note').check();
});
